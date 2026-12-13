import type { PoolClient } from "pg";
import { samePerson } from "../directory/person.ts";
import { isPersonalClaudeCodeSession } from "../model/claude-code-scope.ts";
import { rowToSession } from "../sessions/session-rows.ts";
import { sessionPrivacyLockKey } from "../sessions/session-store.ts";
import { isClaudeCodeModel } from "../model/claude-code-cli.ts";
import { claudeCodeDisplayReply, type Item } from "../sessions/items.ts";
import type { Tenant } from "../tenants/context.ts";
import { randomUUID } from "node:crypto";
import { createPgPool } from "../persistence/pg-pool.ts";
import { jsonbStringify, pgTextSafe } from "../util/text.ts";
import { isObj } from "../util/objects.ts";
import { personalScope, type TurnResult } from "../types.ts";
import type { EnqueueInput, EnqueueResult, ReapEvent, Run, RunStop, RunStore } from "./run-store.ts";
import { countedClaims, isTerminal, runPriority, stopErrorCode, withTraceCarrier } from "./run-store.ts";
import { createRunWatch, NOTIFY_SESSION_AVAILABLE } from "./run-watch.ts";
import { createRunReturns } from "./run-returns.ts";
import { createRunReads } from "./run-reads.ts";
import { rowToRun } from "./run-rows.ts";
import { claimRows, claimThenBind, claimThenLoad, inTenant, type ClaimedRow } from "../tenants/claim.ts";

export interface PostgresRuntime {
  runs: RunStore;
  close(): Promise<void>;
}

function isUniqueViolation(err: unknown): boolean {
  return isObj(err) && err.code === "23505";
}

function executionClassFor(model: string | null | undefined, declined = false): Run["executionClass"] {
  if (!isClaudeCodeModel(model ?? undefined)) return "regular";
  return declined ? "claude-code-decline" : "claude-code";
}

const claimable = (now: string, behindRunning = false) =>
  `candidate.status='pending' AND candidate.retry_after <= ${now}
   AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(candidate, ${now}, ${behindRunning}))`;

export function createPostgresRunStore(
  connectionString: string,
  opts?: { maxClaims?: number; claudeCodeTenant?: string },
): PostgresRuntime {
  const maxClaims = opts?.maxClaims ?? Number.POSITIVE_INFINITY;
  const claudeCodeTenant = opts?.claudeCodeTenant ?? null;

  const pg = createPgPool(connectionString);
  const { query: q, close: closePool } = pg;

  async function getRun(id: string): Promise<Run | null> {
    const { rows } = await q("SELECT * FROM runs WHERE id = $1", [id]);
    return rows[0] ? rowToRun(rows[0]) : null;
  }
  const { close: closeWatch, ...watch } = createRunWatch(connectionString, pg, getRun, claudeCodeTenant);
  function loaded(claim: () => Promise<ClaimedRow[]>): Promise<Run[]> {
    return claimThenLoad(claim, async (ids) =>
      (await q("SELECT * FROM runs WHERE id = ANY($1)", [ids])).rows.map(rowToRun),
    );
  }
  const terminalListeners: Array<(run: Run) => void> = [];
  function settle(run: Run | null): void {
    if (!run || !isTerminal(run.status)) return;
    for (const listener of terminalListeners) listener(run);
  }
  async function finishRun(
    runId: string,
    leaseToken: string | null,
    result: TurnResult,
    client?: PoolClient,
  ): Promise<Run | null> {
    const write = client ? client.query.bind(client) : q;
    const { rows } = await write(
      `UPDATE runs SET status='done', result=$1, lease_token=NULL, lease_expires_at=NULL, finished_at=$2
       WHERE id=$3 AND lease_token=$4 AND status='running' RETURNING *, ${NOTIFY_SESSION_AVAILABLE}`,
      [JSON.stringify(result), Date.now(), runId, leaseToken],
    );
    return rows[0] ? rowToRun(rows[0]) : null;
  }

  async function retire(
    run: Run,
    error: string,
    retry: boolean,
    opts?: { client?: PoolClient; countsAsError?: boolean; retryAfterMs?: number; stop?: RunStop },
  ): Promise<{ requeued: boolean; applied: boolean; terminal?: Run }> {
    const write = opts?.client ? opts.client.query.bind(opts.client) : q;
    const countsAsError = opts?.countsAsError ?? false;
    const errorAttemptsAfter = run.errorAttempts + (countsAsError ? 1 : 0);
    const overClaimed = countedClaims(run) >= maxClaims;
    if (retry && errorAttemptsAfter < run.maxAttempts && !overClaimed) {
      const { rowCount } = await write(
        `UPDATE runs SET status='pending', lease_token=NULL, lease_expires_at=NULL, worker_id=NULL,
           error_attempts=error_attempts+$3, retry_after=$4, last_stop=$5
         WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
        [
          run.id,
          run.leaseToken,
          countsAsError ? 1 : 0,
          Date.now() + Math.max(0, opts?.retryAfterMs ?? 0),
          JSON.stringify(opts?.stop ?? (countsAsError ? { kind: "error" } : { kind: "lease_expired" })),
        ],
      );
      const applied = (rowCount ?? 0) > 0;
      return { requeued: applied, applied };
    }
    const reason =
      !countsAsError && overClaimed && retry && errorAttemptsAfter < run.maxAttempts
        ? `run parked after ${countedClaims(run)} claims without completing (suspected crash loop)`
        : error;
    const result: TurnResult = { status: "failed", sessionId: run.sessionId, reason, ...stopErrorCode(opts?.stop) };
    const { rows } = await write(
      `UPDATE runs SET status='failed', result=$3, lease_token=NULL, lease_expires_at=NULL, worker_id=NULL, finished_at=$4,
         error_attempts=error_attempts+$5
       WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING *, ${NOTIFY_SESSION_AVAILABLE}`,
      [run.id, run.leaseToken, JSON.stringify(result), Date.now(), countsAsError ? 1 : 0],
    );
    const terminal = rows[0] ? rowToRun(rows[0]) : undefined;
    return { requeued: false, applied: !!terminal, terminal };
  }

  async function claim(
    workerId: string,
    ttlMs: number,
    target: { limit?: number; runId?: string } = {},
  ): Promise<Run[]> {
    const now = Date.now();
    try {
      const { rows } = await q(
        `WITH picked AS (
           SELECT candidate.id FROM runs candidate WHERE ${claimable("$3")}
             AND ($4::text IS NULL OR candidate.id=$4)
             AND CASE WHEN candidate.execution_class = 'claude-code'
               THEN candidate.tenant_id=$6::uuid AND qm_try_claude_code_slot(candidate.tenant_id) ELSE true END
           ORDER BY candidate.claim_priority ASC, candidate.created_at ASC, candidate.seq ASC FOR UPDATE SKIP LOCKED LIMIT $5
         )
         UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
           attempts=attempts+1, started_at=COALESCE(started_at,$3)
         FROM picked WHERE runs.id = picked.id RETURNING runs.*`,
        [now + ttlMs, workerId, now, target.runId ?? null, target.limit ?? 1, claudeCodeTenant],
      );
      return rows.map(rowToRun);
    } catch (err) {
      if (isUniqueViolation(err)) return [];
      throw err;
    }
  }

  const runs: RunStore = {
    ...createRunReads(pg),
    ...createRunReturns(pg, loaded),
    ...watch,
    ...(Number.isFinite(maxClaims) ? { maxClaims } : {}),

    async enqueue({ sessionId, request, dedupKey, maxAttempts = 3 }: EnqueueInput): Promise<EnqueueResult> {
      const id = randomUUID();
      const delegating = request.delegatingRunId ? await getRun(request.delegatingRunId) : null;
      const priority = runPriority(request, delegating?.priority ?? null);
      for (;;) {
        const { rows } = await q(
          `INSERT INTO runs(id, session_id, status, request, idempotency_key, attempts, max_attempts, created_at, claim_priority, execution_class)
           VALUES ($1,$2,'pending',$3,$4,0,$5,$6,$7,$8)
           ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
           RETURNING *, ${NOTIFY_SESSION_AVAILABLE}`,
          [
            id,
            sessionId,
            jsonbStringify(withTraceCarrier(request)),
            dedupKey ?? null,
            maxAttempts,
            Date.now(),
            priority,
            executionClassFor(request.model, request.approval?.approved === false),
          ],
        );
        if (rows[0]) return { run: rowToRun(rows[0]), deduped: false };
        const existing = await runs.getByDedupKey(dedupKey!);
        if (existing) return { run: existing, deduped: true };
      }
    },

    async claim(workerId, ttlMs, limit = 1) {
      const now = Date.now();
      const claimed = await claimRows(pg, "claim_runs", [now + ttlMs, workerId, now, limit, claudeCodeTenant]).catch(
        (err: unknown) => {
          if (isUniqueViolation(err)) return [];
          throw err;
        },
      );
      return loaded(async () => claimed);
    },
    claimById: async (runId, workerId, ttlMs) => (await claim(workerId, ttlMs, { runId }))[0] ?? null,
    async personWaiting(createdBefore) {
      return (await claimRows(pg, "claim_waiting_runs", [createdBefore, Date.now(), claudeCodeTenant])).length > 0;
    },
    async personWaitingIn(sessionIds, createdBefore) {
      const { rows } = await q(
        `SELECT DISTINCT candidate.session_id FROM runs candidate WHERE candidate.session_id = ANY($1::text[])
           AND candidate.claim_priority=0 AND candidate.created_at <= $2 AND ${claimable("$3", true)}
           AND (candidate.execution_class <> 'claude-code' OR
             (candidate.tenant_id=$4::uuid AND qm_claude_code_slot_available(candidate.tenant_id, true)))`,
        [sessionIds, createdBefore, Date.now(), claudeCodeTenant],
      );
      return new Set(rows.map((row) => row.session_id as string));
    },

    async heartbeat(runId, leaseToken, ttlMs): Promise<boolean> {
      const { rowCount } = await q(
        "UPDATE runs SET lease_expires_at=$1 WHERE id=$2 AND lease_token=$3 AND status='running'",
        [Date.now() + ttlMs, runId, leaseToken],
      );
      return rowCount > 0;
    },

    async withCurrentLease(tenant, runId, leaseToken, work) {
      return pg.forTenant(tenant).transaction(async (client) => {
        const {
          rows: [current],
        } = await client.query(
          `SELECT lease_expires_at FROM runs WHERE tenant_id=$1 AND id=$2 AND lease_token=$3
             AND status='running' FOR SHARE`,
          [tenant.id, runId, leaseToken],
        );
        if (!current || Number(current.lease_expires_at) <= Date.now()) return false;
        work();
        return true;
      });
    },

    async releaseLease(runId, leaseToken, stop, retryAfter = 0): Promise<boolean> {
      const { rowCount } = await q(
        `UPDATE runs SET status='pending', lease_token=NULL, lease_expires_at=NULL, worker_id=NULL, last_stop=COALESCE($3, last_stop), preemptions=preemptions+$4, handbacks=handbacks+1, retry_after=GREATEST(retry_after, $5) WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
        [runId, leaseToken, stop ? JSON.stringify(stop) : null, stop?.kind === "parked" ? 1 : 0, retryAfter],
      );
      return rowCount > 0;
    },

    async complete(runId, leaseToken, result): Promise<boolean> {
      const terminal = await finishRun(runId, leaseToken, result);
      settle(terminal);
      return !!terminal;
    },

    async fail(runId, leaseToken, error, opts): Promise<{ requeued: boolean }> {
      const run = await getRun(runId);
      if (!run || run.leaseToken !== leaseToken) return { requeued: false };
      const retired = await retire(run, error, opts?.retry !== false, {
        countsAsError: true,
        retryAfterMs: opts?.retryAfterMs,
        ...(opts?.stop ? { stop: opts.stop } : {}),
      });
      settle(retired.terminal ?? null);
      return { requeued: retired.requeued };
    },

    async noteTurnUserSeq(runId: string, seq: number): Promise<boolean> {
      const { rowCount } = await q("UPDATE runs SET turn_user_seq=$2 WHERE id=$1 AND turn_user_seq IS NULL", [
        runId,
        seq,
      ]);
      return rowCount > 0;
    },

    async markBotLimited(tenant, runId): Promise<void> {
      await pg
        .forTenant(tenant)
        .q("UPDATE runs SET bot_limited = true WHERE tenant_id = $1 AND id = $2 AND NOT bot_limited", [
          tenant.id,
          runId,
        ]);
    },

    async rehome(tenant, runId, leaseToken, request): Promise<void> {
      await pg.forTenant(tenant).q(
        `UPDATE runs SET request = CASE WHEN $4::jsonb->'model' = 'null'::jsonb
           THEN (request::jsonb || $4::jsonb) - 'model'
           ELSE request::jsonb || $4::jsonb END::text, execution_class = COALESCE($5, execution_class)
         WHERE tenant_id = $1 AND id = $2 AND lease_token = $3 AND status = 'running'`,
        [
          tenant.id,
          runId,
          leaseToken,
          jsonbStringify(request),
          request.model === undefined ? null : executionClassFor(request.model),
        ],
      );
    },

    publishTerminal: settle,

    onTerminal(listener): void {
      terminalListeners.push(listener);
    },

    get: getRun,

    async editPendingText(runId: string, text: string, expectedText: string): Promise<boolean> {
      const { rowCount } = await q(
        `UPDATE runs SET request = (request::jsonb || jsonb_build_object('text', $2::text, 'displayText', $2::text))::text
         WHERE id = $1 AND status = 'pending' AND attempts = 0 AND turn_user_seq IS NULL
         AND COALESCE(request::jsonb ->> 'displayText', request::jsonb ->> 'text') = $3`,
        [runId, pgTextSafe(text), pgTextSafe(expectedText)],
      );
      return (rowCount ?? 0) > 0;
    },

    async withdraw(runId: string, opts): Promise<boolean> {
      const { rowCount } = await q(
        `DELETE FROM runs WHERE id = $1 AND status = 'pending' AND (NOT $2::boolean OR (attempts = 0 AND turn_user_seq IS NULL)) RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
        [runId, Boolean(opts?.unstartedOnly)],
      );
      return (rowCount ?? 0) > 0;
    },

    async steerQueued(queuedRunId, targetRunId, signal, signals) {
      await signals.runForDedupeKey(signal.dedupeKey!);
      const { rows } = await q(
        `WITH target AS (
           SELECT id FROM runs WHERE id=$2 AND status IN ('pending','running') FOR UPDATE
         ), moved AS (
           DELETE FROM runs WHERE id=$1 AND id<>$2 AND status='pending'
           AND COALESCE(request::jsonb->>'displayText',request::jsonb->>'text') = $5::jsonb->'request'->>'text'
           AND EXISTS (SELECT 1 FROM target) RETURNING id, ${NOTIFY_SESSION_AVAILABLE}
         ), sent AS (
           INSERT INTO run_signals(run_id,kind,text,payload,created_at,dedupe_key)
           SELECT $2,$3,$4,$5,$6,$7 FROM moved RETURNING id
         ) SELECT id, pg_notify('run_signals',$2) FROM sent`,
        [
          queuedRunId,
          targetRunId,
          signal.kind,
          signal.text === undefined ? null : pgTextSafe(signal.text),
          jsonbStringify(signal),
          Date.now(),
          signal.dedupeKey ?? null,
        ],
      );
      return rows[0] ? String(rows[0].id) : undefined;
    },

    async reapExpired(opts?: {
      maxAgeMs?: number;
      onReap?: (event: ReapEvent, tenant: Tenant) => void;
    }): Promise<{ requeued: number; parked: number }> {
      const now = Date.now();
      let requeued = 0;
      let parked = 0;
      const reap = async (id: string, tenant: Tenant): Promise<void> => {
        const outcome = await pg.forTenant(tenant).transaction(async (client) => {
          const {
            rows: [candidate],
          } = await client.query(
            `SELECT * FROM runs WHERE tenant_id=$1 AND id=$2 AND status='running' AND lease_expires_at <= $3
             FOR UPDATE SKIP LOCKED`,
            [tenant.id, id, now],
          );
          if (!candidate) return;
          const run = rowToRun(candidate);
          if (run.claudeCodeReplySaved) {
            const {
              rows: [saved],
            } = await client.query(
              `SELECT i.session_id, i.seq, i.text, i.body, input.seq AS user_seq, i.kind
               FROM items i
               LEFT JOIN qm_saved_chat_input_entries($1, ARRAY[$2::uuid]) input ON input.turn_id = i.turn_id
               WHERE i.tenant_id = $1 AND i.turn_id = $2
                 AND (i.kind = 'Stop' OR
                   (i.kind = 'AgentMessage' AND i.variant IS NULL AND i.body->>'model' = 'claude-code'))
               ORDER BY (i.kind = 'Stop') DESC, i.seq DESC LIMIT 1`,
              [tenant.id, run.id],
            );
            if (saved?.kind === "Stop") {
              const terminal = await finishRun(
                run.id,
                run.leaseToken,
                { status: "silent", sessionId: String(saved.session_id), stopped: true },
                client,
              );
              return terminal ? { run, recovered: terminal } : undefined;
            }
            if (saved && typeof saved.text === "string") {
              const sessionId = String(saved.session_id);
              const {
                rows: [lock],
              } = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired", [
                sessionPrivacyLockKey(tenant.id, sessionId),
              ]);
              if (!lock?.acquired) return;
              const {
                rows: [current],
              } = await client.query(
                `SELECT s.*, ARRAY(SELECT p.principal_id FROM participants p
                   WHERE p.tenant_id = s.tenant_id AND p.session_id = s.id) AS recovery_participants
                 FROM sessions s WHERE s.tenant_id = $1 AND s.id = $2`,
                [tenant.id, sessionId],
              );
              if (
                !current ||
                !isPersonalClaudeCodeSession(rowToSession(current), personalScope(run.request.actor.id)) ||
                !(current.recovery_participants as string[]).every((person) => samePerson(person, run.request.actor.id))
              ) {
                const terminal = await finishRun(
                  run.id,
                  run.leaseToken,
                  { status: "refused", sessionId, reason: "Claude Code requires a private personal chat." },
                  client,
                );
                return terminal ? { run, recovered: terminal } : undefined;
              }
              const userSeq = run.turnUserSeq ?? (saved.user_seq == null ? null : Number(saved.user_seq));
              const result: TurnResult = {
                status: "ok",
                sessionId: String(saved.session_id),
                reply: claudeCodeDisplayReply(saved as Pick<Item, "body" | "text">),
                sourceAssistantEntrySeq: Number(saved.seq),
                ...(userSeq === null ? {} : { sourceUserSeq: userSeq }),
              };
              const terminal = await finishRun(run.id, run.leaseToken, result, client);
              return terminal ? { run, recovered: terminal } : undefined;
            }
            return { run, retired: await retire(run, "saved Claude Code reply is missing", false, { client }) };
          }
          const tooOld = opts?.maxAgeMs !== undefined && run.startedAt !== null && now - run.startedAt > opts.maxAgeMs;
          const reason = tooOld ? "run exceeded max age (reaped)" : "lease expired (reaped)";
          return { run, retired: await retire(run, reason, !tooOld, { client }) };
        });
        if (!outcome) return;
        const { run, retired: r, recovered } = outcome;
        if (!r) {
          settle(recovered);
          return;
        }
        settle(r.terminal ?? null);
        if (!r.applied) return;
        if (r.requeued) requeued++;
        else parked++;
        opts?.onReap?.(
          {
            runId: run.id,
            sessionId: run.sessionId,
            workerId: run.workerId,
            attempts: run.attempts,
            errorAttempts: run.errorAttempts,
            outcome: r.requeued ? "requeued" : "parked",
          },
          tenant,
        );
      };
      await claimThenBind(() => claimRows(pg, "claim_expired_runs", [now]), reap);
      if (opts?.maxAgeMs !== undefined) {
        const expired = await loaded(() =>
          claimRows(pg, "expire_unclaimed_claude_code_runs", [now - opts.maxAgeMs!, now]),
        );
        const byTenant = Map.groupBy(expired, (run) => run.tenantId);
        for (const [tenantId, runs] of byTenant)
          await inTenant(tenantId, async () => {
            for (const run of runs) settle(run);
          });
      }
      return { requeued, parked };
    },

    async deleteByThread(tenant: Tenant, threadRef: string): Promise<string[]> {
      const { rows } = await pg
        .forTenant(tenant)
        .query("DELETE FROM runs WHERE session_id = $1 AND status NOT IN ('pending', 'running') RETURNING id", [
          threadRef,
        ]);
      return rows.map((r) => r.id as string);
    },

    async close(): Promise<void> {
      await closeWatch();
      await closePool();
    },
  };

  return { runs, close: () => runs.close!() };
}
