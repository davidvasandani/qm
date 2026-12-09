import { recordBudgetSpend } from "../ratelimit/postgres-budget.ts";
import { type PgPool, withPgTransaction } from "../persistence/pg-pool.ts";
import { jsonbStringify } from "../util/text.ts";
import { reportFailure } from "../util/errors.ts";
import { claimRows, claimThenBind } from "../tenants/claim.ts";
import type { ScopeId } from "../types.ts";
import type { SessionOrigin, SessionStore, SpendRow } from "./session-store.ts";
import { ancestry, SPEND_INDEXABLE } from "./session-schema.ts";

const DAY_MS = 86_400_000;
const usageCost = (json: string) => `(${json} ->> 'costUsd')::double precision`;

const spendSql = `WITH RECURSIVE ${ancestry(`s.parent_session_id IS NOT NULL AND s.origin = 'conversation'
            AND EXISTS (SELECT 1 FROM session_llm_requests r
                         WHERE r.session_id = s.id AND r.created_at >= $1 AND r.created_at < $2
                           AND r.usage_json IS NOT NULL)`)}, origins AS (
         SELECT DISTINCT ON (session_id) session_id, origin, cron_id
           FROM ancestry ORDER BY session_id, cardinality(path) DESC
       ), rollup AS MATERIALIZED (
         SELECT (r.created_at / 86400000)::bigint AS day, s.scope_id,
              COALESCE(o.origin, s.origin) AS origin,
              COALESCE(o.cron_id, s.origin_id) AS cron_id, r.model,
              COUNT(*) AS calls,
              COALESCE(SUM(cost_usd), 0)::text AS cost_usd,
              COALESCE(SUM(input), 0) AS input,
              COALESCE(SUM(output), 0) AS output,
              COALESCE(SUM(cache_read), 0) AS cache_read,
              COALESCE(SUM(cache_write), 0) AS cache_write
         FROM (SELECT created_at, session_id, model,
                      ${usageCost("spend_usage_json(usage_json)")} AS cost_usd,
                      (spend_usage_json(usage_json) ->> 'input')::bigint AS input,
                      (spend_usage_json(usage_json) ->> 'output')::bigint AS output,
                      (spend_usage_json(usage_json) ->> 'cacheRead')::bigint AS cache_read,
                      (spend_usage_json(usage_json) ->> 'cacheWrite')::bigint AS cache_write
                 FROM session_llm_requests
                WHERE created_at >= $1 AND created_at < $2 AND usage_json IS NOT NULL
                  AND ${SPEND_INDEXABLE}
               UNION ALL
               SELECT created_at, session_id, model,
                      ${usageCost("usage_json::jsonb")} AS cost_usd,
                      (usage_json::jsonb ->> 'input')::bigint AS input,
                      (usage_json::jsonb ->> 'output')::bigint AS output,
                      (usage_json::jsonb ->> 'cacheRead')::bigint AS cache_read,
                      (usage_json::jsonb ->> 'cacheWrite')::bigint AS cache_write
                 FROM session_llm_requests
                WHERE created_at >= $1 AND created_at < $2 AND usage_json IS NOT NULL
                  AND NOT ${SPEND_INDEXABLE}
                  AND EXISTS (SELECT 1 FROM sessions WHERE id = session_llm_requests.session_id)
               OFFSET 0) r
         JOIN sessions s ON s.id = r.session_id
         LEFT JOIN origins o ON o.session_id = s.id
        GROUP BY day, s.scope_id, COALESCE(o.origin, s.origin), COALESCE(o.cron_id, s.origin_id), r.model
       )
       SELECT * FROM rollup`;

function rowToSpendRow(r: Record<string, unknown>): SpendRow {
  return {
    day: Number(r.day),
    model: (r.model as string | null) ?? null,
    scopeId: r.scope_id as ScopeId,
    origin: r.origin as SessionOrigin,
    cronId: (r.cron_id as string | null) ?? null,
    calls: Number(r.calls),
    costUsd: Number(r.cost_usd),
    input: Number(r.input),
    output: Number(r.output),
    cacheRead: Number(r.cache_read),
    cacheWrite: Number(r.cache_write),
  };
}

function compareSpendRows(a: SpendRow, b: SpendRow): number {
  const compare = (left: string | null, right: string | null): number => {
    if (left === right) return 0;
    if (left == null) return 1;
    if (right == null) return -1;
    return left < right ? -1 : 1;
  };
  return (
    a.day - b.day ||
    compare(a.scopeId, b.scopeId) ||
    compare(a.origin, b.origin) ||
    compare(a.cronId, b.cronId) ||
    compare(a.model, b.model)
  );
}

export function createSessionSpend(deps: {
  db: PgPool;
  now: () => number;
}): Pick<
  SessionStore,
  "recordMeteredCheckSpend" | "scopeSpend" | "spendRollup" | "spendReport" | "refreshSpendRollup"
> {
  const { db, now } = deps;
  const { pool, q } = db;

  const meteredSql = (from: string, to: string) => `
    SELECT (recorded_at / 86400000)::bigint AS day, scope_id, 'conversation' AS origin, NULL::text AS cron_id,
           NULL::text AS model, sum(calls) AS calls, sum(cost_usd)::text AS cost_usd, sum(input_tokens) AS input,
           sum(output_tokens) AS output, 0::bigint AS cache_read, 0::bigint AS cache_write
    FROM scope_metered_check_spend
    WHERE tenant_id = qm_bound_tenant() AND recorded_at >= ${from} AND recorded_at < ${to}
    GROUP BY recorded_at / 86400000, scope_id`;

  const meteredDaysSql = (from: string, to: string) => `
    SELECT day, scope_id, 'conversation' AS origin, NULL::text AS cron_id,
           NULL::text AS model, calls, cost_usd::text, input_tokens AS input, output_tokens AS output,
           0::bigint AS cache_read, 0::bigint AS cache_write
    FROM scope_metered_check_spend_days
    WHERE tenant_id = qm_bound_tenant() AND day >= ${from} AND day < ${to}`;

  async function spendRollup(range: { from: number; to: number }): Promise<SpendRow[]> {
    const metered =
      range.from >= 0 && range.from % DAY_MS === 0 && range.to % DAY_MS === 0
        ? meteredDaysSql("$1 / 86400000", "$2 / 86400000")
        : meteredSql("$1", "$2");
    const rows = await q(
      `${spendSql}
       UNION ALL SELECT * FROM (${metered}) m`,
      [range.from, range.to],
    );
    return rows.map(rowToSpendRow).sort(compareSpendRows);
  }

  async function refreshTenantSpend(): Promise<void> {
    const started = Date.now();
    await withPgTransaction(await pool(), async (client) => {
      const changed = await client.query(
        "DELETE FROM session_spend_dirty WHERE session_id IS NOT NULL RETURNING session_id",
      );
      if (!changed.rowCount) return;
      await client.query(
        `WITH RECURSIVE affected(id) AS (
             SELECT unnest($1::text[])
             UNION
             SELECT c.id FROM affected a
               CROSS JOIN LATERAL (SELECT id FROM sessions WHERE parent_session_id = a.id OFFSET 0) c
           )
           INSERT INTO session_spend_dirty(day)
           SELECT DISTINCT d.day FROM affected a
             CROSS JOIN LATERAL (
               SELECT floor(created_at::numeric / 86400000)::bigint AS day FROM session_llm_requests
                WHERE session_id = a.id AND usage_json IS NOT NULL OFFSET 0
             ) d
           ON CONFLICT DO NOTHING`,
        [changed.rows.map((r) => r.session_id)],
      );
    });
    const days = await q(
      `SELECT d.day FROM (SELECT DISTINCT day FROM session_spend_dirty WHERE day IS NOT NULL) d
         LEFT JOIN session_spend_days c ON c.day = d.day
         ORDER BY d.day = max(d.day) OVER () DESC, c.updated_at NULLS FIRST, d.day DESC`,
    );
    for (const [index, { day }] of days.entries()) {
      try {
        await withPgTransaction(await pool(), async (client) => {
          const pending = await client.query("DELETE FROM session_spend_dirty WHERE day = $1 RETURNING day", [day]);
          if (!pending.rowCount) return;
          const updatedAt = now();
          const rows = await client.query(`${spendSql} ORDER BY day, scope_id, origin, cron_id, model`, [
            Number(day) * DAY_MS,
            (Number(day) + 1) * DAY_MS,
          ]);
          const report = jsonbStringify(rows.rows);
          await client.query(
            `INSERT INTO session_spend_days(day, rows, updated_at) VALUES ($1, $2, $3)
               ON CONFLICT (tenant_id, day) DO UPDATE SET rows = EXCLUDED.rows, updated_at = EXCLUDED.updated_at`,
            [day, report, updatedAt],
          );
        });
      } catch (error) {
        reportFailure("spend: refresh daily totals", error);
        continue;
      }
      if (index > 0 && Date.now() - started >= 5_000) break;
    }
  }

  return {
    async recordMeteredCheckSpend(tenant, scope, inputTokens, outputTokens, costUsd, receipt) {
      const at = now();
      const dbTenant = db.forTenant(tenant);
      const sql = `INSERT INTO scope_metered_check_spend (tenant_id, recorded_at, scope_id, calls, input_tokens, output_tokens, cost_usd)
         VALUES ($1, $2, $3, 1, $4, $5, $6)
         ON CONFLICT (tenant_id, recorded_at, scope_id) DO UPDATE SET
           calls = scope_metered_check_spend.calls + 1,
           input_tokens = scope_metered_check_spend.input_tokens + EXCLUDED.input_tokens,
           output_tokens = scope_metered_check_spend.output_tokens + EXCLUDED.output_tokens,
           cost_usd = scope_metered_check_spend.cost_usd + EXCLUDED.cost_usd`;
      const params = [tenant.id, at, scope, Math.ceil(inputTokens), Math.ceil(outputTokens), costUsd];
      if (!receipt) {
        await dbTenant.q(sql, params);
        return;
      }
      const persist = () =>
        dbTenant.transaction(async (client) => {
          const key = `metered-check:${receipt.id}`;
          const claim = await client.query(
            `INSERT INTO idempotency(tenant_id, id, json)
           VALUES ($1, $2, jsonb_build_object('key', $2::text, 'at', $3::bigint))
           ON CONFLICT (tenant_id, id) DO NOTHING RETURNING id`,
            [tenant.id, key, at],
          );
          if (!claim.rowCount) return;
          await client.query(sql, params);
          if (receipt.budget)
            await recordBudgetSpend(client, tenant, receipt.budget.principalId, costUsd, at, receipt.budget.windowMs);
        });
      await persist().catch(persist);
    },

    async scopeSpend(tenant, scope, range) {
      const [row] = await db.forTenant(tenant).q(
        `WITH completed_days AS MATERIALIZED (
          SELECT c.day FROM session_spend_days c
          WHERE c.tenant_id = $1 AND c.day >= ($3::bigint + 86399999) / 86400000 AND c.day < LEAST($4::bigint, $5::bigint) / 86400000
            AND NOT EXISTS (
              SELECT 1 FROM session_spend_dirty d
              WHERE d.tenant_id = c.tenant_id AND d.day = c.day
            )
        ), live_days AS (
          SELECT day FROM generate_series($3 / 86400000, ($5::bigint - 1) / 86400000) day
          WHERE day NOT IN (SELECT day FROM completed_days)
        ), metered_boundary_days AS (
          SELECT DISTINCT day
          FROM (VALUES ($3 / 86400000), ($4 / 86400000), (($5 - 1) / 86400000)) AS bounds(day)
          WHERE day * 86400000 < $5 AND (day + 1) * 86400000 > $3
            AND (day * 86400000 < $3 OR (day + 1) * 86400000 > $5
              OR ($4 > day * 86400000 AND $4 < (day + 1) * 86400000))
        ), charges AS (
          SELECT false AS today, s.cost_usd
          FROM completed_days c JOIN session_scope_spend_days s ON s.tenant_id = $1 AND s.scope_id = $2 AND s.day = c.day
          UNION ALL
          SELECT r.created_at >= $4 AS today,
            ${usageCost("COALESCE(spend_usage_json(r.usage_json), r.usage_json::jsonb)")} AS cost_usd
          FROM live_days d CROSS JOIN sessions s
          JOIN session_llm_requests r ON r.tenant_id = s.tenant_id AND r.session_id = s.id
            AND r.created_at >= GREATEST($3, d.day * 86400000)
            AND r.created_at < LEAST($5, (d.day + 1) * 86400000)
          WHERE s.tenant_id = $1 AND s.scope_id = $2 AND r.usage_json IS NOT NULL
          UNION ALL
          SELECT day * 86400000 >= $4, cost_usd FROM scope_metered_check_spend_days
          WHERE tenant_id = $1 AND scope_id = $2 AND day >= ($3 + 86399999) / 86400000 AND day < $5 / 86400000
            AND day NOT IN (SELECT day FROM metered_boundary_days)
          UNION ALL
          SELECT r.recorded_at >= $4, r.cost_usd
          FROM metered_boundary_days d JOIN scope_metered_check_spend r
            ON r.tenant_id = $1 AND r.scope_id = $2
            AND r.recorded_at >= GREATEST($3, d.day * 86400000)
            AND r.recorded_at < LEAST($5, (d.day + 1) * 86400000)
        )
        SELECT COALESCE(sum(cost_usd) FILTER (WHERE today), 0) AS today, COALESCE(sum(cost_usd), 0) AS month
        FROM charges`,
        [tenant.id, scope, range.from, range.today, range.to],
      );
      return { today: Number(row?.today ?? 0), month: Number(row?.month ?? 0) };
    },

    spendRollup,

    async spendReport(range) {
      const dayMs = DAY_MS;
      if (range.from < 0 || range.from % dayMs || range.to % dayMs) {
        return { rows: await spendRollup(range) };
      }
      let asOf = now();
      const days = await q(
        `WITH pending AS (SELECT DISTINCT day FROM session_spend_dirty WHERE day >= $1 AND day < $2)
         SELECT COALESCE(c.day, p.day) AS day, c.rows, c.updated_at,
                p.day IS NOT NULL OR EXISTS (SELECT 1 FROM session_spend_dirty WHERE session_id IS NOT NULL) AS pending
           FROM (SELECT * FROM session_spend_days WHERE day >= $1 AND day < $2) c
           FULL JOIN pending p ON p.day = c.day
         UNION ALL
         SELECT day, jsonb_agg(to_jsonb(m)), NULL::bigint, false
         FROM (${meteredDaysSql("$1", "$2")}) m GROUP BY day
         ORDER BY day`,
        [range.from / dayMs, range.to / dayMs],
      );
      const rows: SpendRow[] = [];
      for (const day of days) {
        if (day.rows === null) {
          const from = Number(day.day) * dayMs;
          rows.push(...(await q(spendSql, [from, from + dayMs])).map(rowToSpendRow));
          continue;
        }
        rows.push(...(day.rows as Record<string, unknown>[]).map(rowToSpendRow));
        if (day.pending) asOf = Math.min(asOf, Number(day.updated_at));
      }
      return { rows: rows.sort(compareSpendRows), asOf };
    },

    async refreshSpendRollup() {
      await claimThenBind(() => claimRows(db, "claim_dirty_spend"), refreshTenantSpend);
    },
  };
}
