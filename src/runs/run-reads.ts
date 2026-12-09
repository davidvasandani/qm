import type { TurnRequest } from "../types.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import type { Run, RunStore } from "./run-store.ts";
import { rowToRun, turnOrder } from "./run-rows.ts";

export function createRunReads(
  pg: PgPool,
): Pick<
  RunStore,
  | "getByDedupKey"
  | "requestSources"
  | "activeForThreads"
  | "activeForThread"
  | "inFlightForThread"
  | "hasEphemeralRunForThread"
  | "inFlight"
  | "activeSessionIds"
  | "queuedRunRecovery"
  | "list"
> {
  const { query: q } = pg;
  const reads: Pick<
    RunStore,
    | "getByDedupKey"
    | "requestSources"
    | "activeForThreads"
    | "activeForThread"
    | "inFlightForThread"
    | "hasEphemeralRunForThread"
    | "inFlight"
    | "activeSessionIds"
    | "queuedRunRecovery"
    | "list"
  > = {
    async getByDedupKey(dedupKey) {
      const { rows } = await q(`SELECT * FROM runs WHERE idempotency_key = $1`, [dedupKey]);
      return rows[0] ? rowToRun(rows[0]) : null;
    },

    async requestSources(tenant, runIds) {
      if (!runIds.length) return new Map();
      const rows = await pg.forTenant(tenant).q(
        `SELECT id, request::jsonb -> 'actor' ->> 'id' AS actor, request::jsonb -> 'origin' ->> 'kind' AS origin,
                request::jsonb ->> 'surface' AS surface
         FROM runs WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [tenant.id, [...new Set(runIds)]],
      );
      return new Map(
        rows.map((row) => [
          row.id as string,
          {
            actorId: row.actor as string,
            ...(row.origin ? { origin: { kind: row.origin } } : {}),
            ...(row.surface ? { surface: row.surface as string } : {}),
          },
        ]),
      );
    },

    async activeForThreads(threadRefs) {
      if (!threadRefs.length) return new Map();
      const { rows } = await q(
        `SELECT current.* FROM unnest($1::text[]) AS threads(id)
         CROSS JOIN LATERAL (
           SELECT * FROM runs WHERE session_id = threads.id AND status IN ('pending', 'running')
           ORDER BY status = 'running' DESC, ${turnOrder("runs")} LIMIT 1
         ) current`,
        [[...new Set(threadRefs)]],
      );
      return new Map(
        rows.map((row) => {
          const run = rowToRun(row);
          return [run.sessionId, run];
        }),
      );
    },
    async activeForThread(sessionId: string): Promise<Run | null> {
      return (await reads.activeForThreads([sessionId])).get(sessionId) ?? null;
    },

    async hasEphemeralRunForThread(tenant, threadRef, actorIds) {
      const [row] = await pg.forTenant(tenant).q(
        `SELECT EXISTS (
           SELECT 1 FROM runs WHERE tenant_id = $1 AND session_id = $2
             AND request::jsonb->>'ephemeral' = 'true' AND request::jsonb#>>'{actor,id}' = ANY($3::text[])
         ) AS present`,
        [tenant.id, threadRef, actorIds],
      );
      return row?.present === true;
    },

    async inFlightForThread(sessionId: string): Promise<Run[]> {
      const { rows } = await q(
        `SELECT * FROM runs WHERE session_id = $1 AND status IN ('pending','running') ORDER BY (status = 'running') DESC, ${turnOrder("runs")}`,
        [sessionId],
      );
      return rows.map(rowToRun);
    },

    async inFlight(tenant, actorIds) {
      const rows = await pg.forTenant(tenant).q(
        `SELECT * FROM runs WHERE tenant_id = $1 AND status IN ('pending','running')
           AND request::jsonb -> 'actor' ->> 'id' = ANY($2::text[])`,
        [tenant.id, actorIds],
      );
      return rows.map(rowToRun);
    },

    async activeSessionIds(): Promise<string[]> {
      const { rows } = await q("SELECT DISTINCT session_id FROM runs WHERE status IN ('pending','running')");
      return rows.map((r) => r.session_id as string);
    },

    async queuedRunRecovery(tenant, threadRef, actorIds, ids, hidden) {
      if (hidden) {
        const rows = await pg.forTenant(tenant).q(
          `SELECT id, status, CASE WHEN NOT qm_run_saved_chat_input(r)
             THEN result::jsonb->>'refusalKind' END AS "refusalKind"
           FROM runs r WHERE tenant_id = $1 AND session_id = $2 AND id = ANY($3::text[])
             AND request::jsonb#>>'{actor,id}' = ANY($4::text[])
             AND request::jsonb->>'ephemeral' = 'true'
             AND NOT EXISTS (
               SELECT 1 FROM ephemeral_chat_discards d WHERE d.tenant_id = r.tenant_id AND d.thread_ref = $2
             )`,
          [tenant.id, threadRef, ids, actorIds],
        );
        const running = new Set(
          rows.filter(({ status }) => status === "pending" || status === "running").map(({ id }) => String(id)),
        );
        const hiddenUnsent = rows.flatMap(({ id, refusalKind, status }) =>
          (status === "done" || status === "failed") &&
          (refusalKind === "claude_code_unsent" ||
            refusalKind === "claude_code_expired" ||
            refusalKind === "claude_code_route_changed")
            ? [{ id: String(id), routeChanged: refusalKind === "claude_code_route_changed" }]
            : [],
        );
        return { drafts: [], missing: [], settled: ids.filter((id) => !running.has(id)), hiddenUnsent };
      }
      const nonces = ids.filter((id) => id.startsWith("send:"));
      const keys = new Map<string, string>(
        actorIds.flatMap((actor) =>
          nonces.map((nonce) => [`web:${encodeURIComponent(actor)}:${nonce.slice(5)}`, nonce] as const),
        ),
      );
      const rows = await pg.forTenant(tenant).q(
        `SELECT id, status, COALESCE(request::jsonb->>'idempotencyKey', idempotency_key) AS key,
           CASE WHEN status IN ('done', 'failed') AND NOT qm_run_saved_chat_input(runs)
             AND ((request::jsonb->>'surface' = 'web' AND (status = 'failed' OR result::jsonb->>'status' IN ('refused', 'failed')))
               OR result::jsonb->>'refusalKind' IN ('claude_code_route_changed', 'claude_code_expired', 'claude_code_unsent'))
             THEN COALESCE(request::jsonb->>'displayText', request::jsonb->>'text', '') END AS text,
           request::jsonb->'attachments' AS attachments,
           result::jsonb->>'reason' AS reason,
           result::jsonb->>'refusalKind' AS "refusalKind"
         FROM runs WHERE tenant_id = $1 AND session_id = $2
           AND (id = ANY($3::text[]) OR (
             COALESCE(request::jsonb->>'idempotencyKey', idempotency_key) IS NOT NULL
             AND COALESCE(request::jsonb->>'idempotencyKey', idempotency_key) = ANY($5::text[])))
           AND request::jsonb#>>'{actor,id}' = ANY($4::text[])
           AND request::jsonb->>'ephemeral' IS DISTINCT FROM 'true'
           AND NOT EXISTS (
             SELECT 1 FROM sessions s WHERE s.tenant_id = runs.tenant_id AND s.thread_ref = $2 AND s.ephemeral
           )
         ORDER BY created_at, seq`,
        [tenant.id, threadRef, ids, actorIds, [...keys.keys()]],
      );
      const matched = new Map(
        rows.flatMap((row) => {
          const nonce = keys.get(String(row.key));
          return nonce ? [[String(row.id), row] as const, [nonce, row] as const] : [[String(row.id), row] as const];
        }),
      );
      const unmatchedKeys = [...keys].filter(([, nonce]) => !matched.has(nonce)).map(([key]) => key);
      const steerReceipts = unmatchedKeys.length
        ? await pg.forTenant(tenant).q(
            `SELECT DISTINCT ON (s.payload#>>'{request,idempotencyKey}')
               replay.id, s.payload#>>'{request,idempotencyKey}' AS key,
               COALESCE(replay.status, CASE WHEN s.consumed_at IS NULL THEN 'pending' ELSE 'done' END) AS status,
               CASE
                 WHEN replay.id IS NOT NULL AND NOT qm_run_saved_chat_input(replay)
                   AND (replay.result::jsonb->>'status' = 'refused' OR replay.status = 'failed')
                   THEN COALESCE(replay.request::jsonb->>'displayText', s.payload#>>'{request,text}', s.text, '')
                 WHEN s.replay_outcome->>'kind' = 'dropped' OR s.replay_outcome#>>'{result,status}' = 'refused'
                   THEN COALESCE(s.payload#>>'{request,text}', s.text, '')
               END AS text,
               COALESCE(replay.request::jsonb->'attachments', s.payload#>'{request,attachments}') AS attachments,
               COALESCE(replay.result::jsonb->>'reason', s.replay_outcome#>>'{result,reason}') AS reason,
               replay.result::jsonb->>'refusalKind' AS "refusalKind"
             FROM run_signals s
             LEFT JOIN runs replay ON replay.tenant_id = s.tenant_id AND replay.id = s.replay_outcome->>'runId'
               AND replay.session_id = $2 AND replay.request::jsonb#>>'{actor,id}' = ANY($3::text[])
               AND replay.request::jsonb->>'ephemeral' IS DISTINCT FROM 'true'
             WHERE s.tenant_id = $1 AND s.kind = 'steer' AND s.dedupe_key IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM runs r WHERE r.tenant_id = s.tenant_id AND r.id = s.run_id
                   AND r.request::jsonb->>'ephemeral' IS DISTINCT FROM 'true'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM sessions chat WHERE chat.tenant_id = s.tenant_id AND chat.thread_ref = $2 AND chat.ephemeral
               )
               AND s.payload#>>'{request,ephemeral}' IS DISTINCT FROM 'true'
               AND s.payload#>>'{request,conversation,threadRef}' = $2
               AND s.payload#>>'{request,actor,externalId}' = ANY($3::text[])
               AND s.payload#>>'{request,idempotencyKey}' = ANY($4::text[])
               AND (s.dedupe_key = s.payload#>>'{request,idempotencyKey}'
                 OR starts_with(s.dedupe_key, (s.payload#>>'{request,idempotencyKey}') || ':project-'))
             ORDER BY s.payload#>>'{request,idempotencyKey}', s.id DESC`,
            [tenant.id, threadRef, actorIds, unmatchedKeys],
          )
        : [];
      for (const receipt of steerReceipts) {
        const nonce = keys.get(String(receipt.key));
        if (nonce) matched.set(nonce, { ...receipt, id: receipt.id ?? nonce });
      }
      const settled: string[] = [];
      const drafts = new Map<string, Awaited<ReturnType<RunStore["queuedRunRecovery"]>>["drafts"][number]>();
      for (const token of ids) {
        const row = matched.get(token);
        if (row?.status === "pending" || row?.status === "running") continue;
        if (row || !token.startsWith("send:")) settled.push(token);
        if (!row || typeof row.text !== "string") continue;
        const { id, text, attachments, reason, refusalKind } = row;
        const refs = Array.isArray(attachments) ? (attachments as NonNullable<TurnRequest["attachments"]>) : [];
        if (!text && !refs.length) continue;
        if (drafts.has(String(id)) && !token.startsWith("send:")) continue;
        drafts.set(String(id), {
          id: token,
          ...(token !== String(id) ? { runId: String(id) } : {}),
          text,
          ...(refs.length ? { attachments: refs } : {}),
          ...(typeof reason === "string" ? { reason } : {}),
          routeChanged: refusalKind === "claude_code_route_changed",
        });
      }
      return {
        settled,
        missing: nonces.filter((nonce) => !matched.has(nonce)),
        drafts: [...drafts.values()],
      };
    },

    async list({
      limit = 200,
      threadRef,
      surface,
    }: { limit?: number; threadRef?: string; surface?: string } = {}): Promise<Run[]> {
      const { rows } = threadRef
        ? await q(
            surface
              ? "SELECT * FROM runs WHERE session_id = $1 AND request::jsonb ->> 'surface' = $3 ORDER BY created_at DESC, seq DESC LIMIT $2"
              : "SELECT * FROM runs WHERE session_id = $1 OR starts_with(session_id, $1 || ':task:') OR starts_with(session_id, $1 || ':status:') ORDER BY created_at DESC, seq DESC LIMIT $2",
            surface ? [threadRef, limit, surface] : [threadRef, limit],
          )
        : await q("SELECT * FROM runs ORDER BY created_at DESC, seq DESC LIMIT $1", [limit]);
      return rows.map(rowToRun);
    },
  };
  return reads;
}
