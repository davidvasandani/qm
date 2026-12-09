import { withPrivateClaudeCodeSession } from "../model/claude-code-scope.ts";
import { isClaudeCodeModel } from "../model/claude-code-cli.ts";
import { claudeCodeDisplayReply, type Item } from "../sessions/items.ts";
import type { Tenant } from "../tenants/context.ts";
import { randomUUID } from "node:crypto";
import { createPgPool } from "../persistence/pg-pool.ts";
import { jsonbStringify, pgTextSafe } from "../util/text.ts";
import { isObj } from "../util/objects.ts";
import { reportFailureAs } from "../util/errors.ts";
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

const claimable = (now: string, behindRunning = false) =>
  `candidate.status='pending' AND candidate.retry_after <= ${now}
   AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(candidate, ${now}, ${behindRunning}))`;

const FENCE_HOLD_MS = 600_000;
const runAgeCutoff = (now: number, maxAgeMs: number): number => Math.floor(now - maxAgeMs);

export function createPostgresRunStore(
  connectionString: string,
  opts?: {
    maxClaims?: number;
    claudeCodeTenant?: string;
    claudeCodeMaxAgeMs?: number;
    privacy?: Parameters<typeof withPrivateClaudeCodeSession>[0];
  },
): PostgresRuntime {
  const maxClaims = opts?.maxClaims ?? Number.POSITIVE_INFINITY;
  const claudeCodeTenant = opts?.claudeCodeTenant ?? null;
  const claudeCodeMaxAgeMs = opts?.claudeCodeMaxAgeMs;
  const claudeCreatedAfter = (now: number): number | null =>
    claudeCodeTenant && claudeCodeMaxAgeMs !== undefined ? runAgeCutoff(now, claudeCodeMaxAgeMs) : null;
  const privacy = opts?.privacy;

  const pg = createPgPool(connectionString);
  const { query: q, close: closePool } = pg;

  async function getRun(id: string): Promise<Run | null> {
    const { rows } = await q("SELECT * FROM runs WHERE id = $1", [id]);
    return rows[0] ? rowToRun(rows[0]) : null;
  }
  const { close: closeWatch, ...watch } = createRunWatch(
    connectionString,
    pg,
    getRun,
    claudeCodeTenant,
    claudeCreatedAfter,
  );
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
  async function retire(
    run: Run,
    error: string,
    retry: boolean,
    opts?: {
      ifExpiredAt?: number;
      countsAsError?: boolean;
      retryAfterMs?: number;
      stop?: RunStop;
      recoverDraft?: boolean;
    },
  ): Promise<{ requeued: boolean; applied: boolean }> {
    const ifExpiredAt = opts?.ifExpiredAt ?? null;
    const countsAsError = opts?.countsAsError ?? false;
    const errorAttemptsAfter = run.errorAttempts + (countsAsError ? 1 : 0);
    const overClaimed = countedClaims(run) >= maxClaims;
    if (retry && errorAttemptsAfter < run.maxAttempts && !overClaimed) {
      const { rowCount } = await q(
        `UPDATE runs SET status='pending', lease_token=NULL, lease_expires_at=NULL, worker_id=NULL,
           error_attempts=error_attempts+$4, retry_after=$5, last_stop=$6
         WHERE id=$1 AND lease_token=$2 AND status='running' AND ($3::bigint IS NULL OR lease_expires_at <= $3) RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
        [
          run.id,
          run.leaseToken,
          ifExpiredAt,
          countsAsError ? 1 : 0,
          Date.now() + Math.max(0, opts?.retryAfterMs ?? 0),
          JSON.stringify(opts?.stop ?? (countsAsError ? { kind: "error" } : { kind: "lease_expired" })),
        ],
      );
      return { requeued: rowCount > 0, applied: rowCount > 0 };
    }
    const reason =
      !countsAsError && overClaimed && retry && errorAttemptsAfter < run.maxAttempts
        ? `run parked after ${countedClaims(run)} claims without completing (suspected crash loop)`
        : error;
    const result: TurnResult = { status: "failed", sessionId: run.sessionId, reason, ...stopErrorCode(opts?.stop) };
    const { rowCount } = await q(
      `UPDATE runs SET status='failed',
         result=CASE WHEN $7::boolean AND NOT qm_run_saved_chat_input(runs)
           THEN ($4::text::jsonb || jsonb_build_object('refusalKind', 'claude_code_unsent'))::text ELSE $4 END,
         lease_token=NULL, lease_expires_at=NULL, worker_id=NULL, finished_at=$5,
         error_attempts=error_attempts+$6
       WHERE id=$1 AND lease_token=$2 AND status='running' AND ($3::bigint IS NULL OR lease_expires_at <= $3) RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
      [
        run.id,
        run.leaseToken,
        ifExpiredAt,
        JSON.stringify(result),
        Date.now(),
        countsAsError ? 1 : 0,
        opts?.recoverDraft ?? false,
      ],
    );
    if (rowCount > 0) settle(await getRun(run.id));
    return { requeued: false, applied: rowCount > 0 };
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
             AND CASE WHEN qm_run_uses_claude_code(candidate.request)
               THEN candidate.tenant_id=$6::uuid AND ($7::bigint IS NULL OR candidate.created_at > $7)
                 AND qm_try_claude_code_slot(candidate.tenant_id) ELSE true END
           ORDER BY candidate.claim_priority ASC, candidate.created_at ASC, candidate.seq ASC FOR UPDATE SKIP LOCKED LIMIT $5
         )
         UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
           attempts=attempts+1, started_at=COALESCE(started_at,$3)
         FROM picked WHERE runs.id = picked.id RETURNING runs.*`,
        [
          now + ttlMs,
          workerId,
          now,
          target.runId ?? null,
          target.limit ?? 1,
          claudeCodeTenant,
          claudeCreatedAfter(now),
        ],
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
      const insert = `INSERT INTO runs(id, session_id, status, request, idempotency_key, attempts, max_attempts, created_at, claim_priority, claude_code_decline)
        VALUES ($1,$2,'pending',$3,$4,0,$5,$6,$7,$8)
        ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`;
      const statement = request.ephemeral
        ? `WITH inserted AS (${insert} RETURNING *), consumed AS (
             DELETE FROM ephemeral_chat_admissions a USING inserted r
             WHERE a.tenant_id = r.tenant_id AND a.thread_ref = r.session_id
           ) SELECT *, ${NOTIFY_SESSION_AVAILABLE} FROM inserted`
        : `${insert} RETURNING *, ${NOTIFY_SESSION_AVAILABLE}`;
      for (;;) {
        const { rows } = await q(statement, [
          id,
          sessionId,
          jsonbStringify(withTraceCarrier(request)),
          dedupKey ?? null,
          maxAttempts,
          Date.now(),
          priority,
          request.approval?.approved === false && isClaudeCodeModel(request.model),
        ]);
        if (rows[0]) return { run: rowToRun(rows[0]), deduped: false };
        const existing = await runs.getByDedupKey(dedupKey!);
        if (existing) return { run: existing, deduped: true };
      }
    },

    async claim(workerId, ttlMs, limit = 1) {
      const now = Date.now();
      const claimed = await claimRows(pg, "claim_runs", [
        now + ttlMs,
        workerId,
        now,
        limit,
        claudeCodeTenant,
        claudeCreatedAfter(now),
      ]).catch((err: unknown) => {
        if (isUniqueViolation(err)) return [];
        throw err;
      });
      return loaded(async () => claimed);
    },
    claimById: async (runId, workerId, ttlMs) => (await claim(workerId, ttlMs, { runId }))[0] ?? null,
    async personWaiting(createdBefore) {
      const now = Date.now();
      const waiting = await claimRows(pg, "claim_waiting_runs", [
        createdBefore,
        now,
        claudeCodeTenant,
        claudeCreatedAfter(now),
      ]);
      return waiting.length > 0;
    },
    async personWaitingIn(sessionIds, createdBefore) {
      const now = Date.now();
      const { rows } = await q(
        `SELECT DISTINCT candidate.session_id FROM runs candidate WHERE candidate.session_id = ANY($1::text[])
           AND candidate.claim_priority=0 AND candidate.created_at <= $2 AND ${claimable("$3", true)}
           AND (NOT qm_run_uses_claude_code(candidate.request) OR
             (candidate.tenant_id=$4::uuid AND ($5::bigint IS NULL OR candidate.created_at > $5)
               AND qm_claude_code_slot_available(candidate.tenant_id, true)))`,
        [sessionIds, createdBefore, now, claudeCodeTenant, claudeCreatedAfter(now)],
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
        await work();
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
      const { rowCount } = await q(
        `UPDATE runs SET status='done', result=$1, lease_token=NULL, lease_expires_at=NULL, finished_at=$2
         WHERE id=$3 AND lease_token=$4 RETURNING ${NOTIFY_SESSION_AVAILABLE}`,
        [JSON.stringify(result), Date.now(), runId, leaseToken],
      );
      if (rowCount > 0) {
        settle(await getRun(runId));
        return true;
      }
      return false;
    },

    async fail(runId, leaseToken, error, opts): Promise<{ requeued: boolean }> {
      const run = await getRun(runId);
      if (!run || run.leaseToken !== leaseToken) return { requeued: false };
      return {
        requeued: (
          await retire(run, error, opts?.retry !== false, {
            countsAsError: true,
            recoverDraft: isClaudeCodeModel(run.request.model) && !run.request.approval,
            retryAfterMs: opts?.retryAfterMs,
            ...(opts?.stop ? { stop: opts.stop } : {}),
          })
        ).requeued,
      };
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
           ELSE request::jsonb || $4::jsonb END::text,
         claude_code_decline = CASE WHEN $4::jsonb ? 'model'
           THEN qm_run_declines_claude_code((request::jsonb || $4::jsonb)::text) ELSE claude_code_decline END
         WHERE tenant_id = $1 AND id = $2 AND lease_token = $3 AND status = 'running'`,
        [tenant.id, runId, leaseToken, pgTextSafe(JSON.stringify(request))],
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
        `WITH removed AS (
           DELETE FROM runs WHERE id = $1 AND status = 'pending'
             AND (NOT $2::boolean OR (attempts = 0 AND turn_user_seq IS NULL))
           RETURNING tenant_id, id, session_id
         ), signals AS (
           DELETE FROM run_signals s USING removed r WHERE $3 AND s.tenant_id = r.tenant_id AND s.run_id = r.id
         ), activity AS (
           DELETE FROM run_activity a USING removed r WHERE $3 AND a.tenant_id = r.tenant_id AND a.run_id = r.id
         )
         SELECT ${NOTIFY_SESSION_AVAILABLE} FROM removed`,
        [runId, Boolean(opts?.unstartedOnly), Boolean(opts?.purgeSignals)],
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
        const run = await getRun(id);
        if (!run) return;
        const tooOld = opts?.maxAgeMs !== undefined && run.startedAt !== null && now - run.startedAt > opts.maxAgeMs;
        const reason = tooOld ? "run exceeded max age (reaped)" : "lease expired (reaped)";
        const fenceToken = randomUUID();
        const fenced = await q(
          "UPDATE runs SET lease_token=$1, lease_expires_at=$5 WHERE id=$2 AND lease_token=$3 AND status='running' AND lease_expires_at <= $4 RETURNING *",
          [fenceToken, run.id, run.leaseToken, now, now + FENCE_HOLD_MS],
        );
        if (!fenced.rows[0]) return;
        const fencedRun = rowToRun(fenced.rows[0]);
        if (fencedRun.claudeCodeReplySaved) {
          const [saved] = await pg.forTenant(tenant).q(
            `SELECT i.session_id, i.seq, i.text, i.body FROM sessions s
               JOIN items i ON i.tenant_id = s.tenant_id AND i.session_id = s.id
               WHERE s.tenant_id = $1 AND s.thread_ref = $3 AND i.turn_id = $2
                 AND i.kind = 'AgentMessage' AND i.variant IS NULL AND i.body->>'model' = 'claude-code'
               ORDER BY i.seq DESC LIMIT 1`,
            [tenant.id, fencedRun.id, fencedRun.sessionId],
          );
          if (saved && typeof saved.text === "string") {
            const sessionId = String(saved.session_id);
            const actor = fencedRun.request.actor.id;
            const recovered = privacy
              ? await withPrivateClaudeCodeSession(
                  privacy,
                  tenant,
                  sessionId,
                  personalScope(actor),
                  actor,
                  undefined,
                  () =>
                    runs.complete(fencedRun.id, fenceToken, {
                      status: "ok",
                      sessionId,
                      reply: claudeCodeDisplayReply(saved as Pick<Item, "body" | "text">),
                      sourceAssistantEntrySeq: Number(saved.seq),
                      ...(fencedRun.turnUserSeq !== null ? { sourceUserSeq: fencedRun.turnUserSeq } : {}),
                    }),
                ).catch(reportFailureAs("Claude Code saved reply recovery will retry", "retry" as const))
              : false;
            if (recovered === "retry") return;
            if (!recovered)
              await runs.complete(fencedRun.id, fenceToken, {
                status: "refused",
                sessionId,
                reason: "Claude Code requires a private personal chat.",
              });
            return;
          }
        }
        const r = await retire(fencedRun, reason, !tooOld, {
          recoverDraft: isClaudeCodeModel(fencedRun.request.model) && !fencedRun.request.approval,
        });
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
        const cutoff = runAgeCutoff(now, opts.maxAgeMs);
        const expired = await claimThenLoad(
          () => claimRows(pg, "claim_claude_code_expiry_candidates", [cutoff]),
          async (ids, tenant) =>
            (
              await pg.forTenant(tenant).q(
                `WITH expired AS (
                   SELECT id FROM runs WHERE tenant_id = $1 AND id = ANY($2::text[])
                     AND status = 'pending' AND qm_run_uses_claude_code(request) AND created_at <= $3
                   FOR UPDATE SKIP LOCKED
                 )
                 UPDATE runs SET status = 'done', finished_at = $4,
                   result = CASE WHEN qm_run_saved_chat_input(runs) THEN
                     jsonb_build_object('status', 'refused', 'reason', 'Claude Code did not finish before the saved turn expired.')::text
                   ELSE
                     jsonb_build_object('status', 'refused', 'refusalKind', 'claude_code_expired',
                       'reason', 'Claude Code was unavailable before this queued turn expired.')::text
                   END
                 FROM expired WHERE runs.tenant_id = $1 AND runs.id = expired.id RETURNING runs.*, ${NOTIFY_SESSION_AVAILABLE}`,
                [tenant.id, ids, cutoff, now],
              )
            ).map(rowToRun),
        );
        const byTenant = Map.groupBy(expired, (run) => run.tenantId);
        for (const [tenantId, runs] of byTenant)
          await inTenant(tenantId, async () => {
            for (const run of runs) settle(run);
          });
      }
      return { requeued, parked };
    },

    async deleteByThread(tenant: Tenant, threadRef: string, ephemeralActorIds?: readonly string[]): Promise<void> {
      await pg.forTenant(tenant).query(
        `WITH removed AS (
           DELETE FROM runs WHERE tenant_id = $1 AND session_id = $2 AND status NOT IN ('pending', 'running')
             AND ($3::text[] IS NULL OR (request::jsonb->>'ephemeral' = 'true'
               AND request::jsonb#>>'{actor,id}' = ANY($3::text[])))
           RETURNING tenant_id, id
         ), signals AS (
           DELETE FROM run_signals s USING removed r WHERE s.tenant_id = r.tenant_id AND s.run_id = r.id
         )
         DELETE FROM run_activity a USING removed r WHERE a.tenant_id = r.tenant_id AND a.run_id = r.id`,
        [tenant.id, threadRef, ephemeralActorIds ?? null],
      );
    },

    async close(): Promise<void> {
      await closeWatch();
      await closePool();
    },
  };

  return { runs, close: () => runs.close!() };
}
