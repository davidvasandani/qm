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

    async queuedRunRecovery(tenant, threadRef, actorIds, ids) {
      const rows = await pg.forTenant(tenant).q(
        `WITH eligible AS MATERIALIZED (
           SELECT id, status, turn_user_seq, request::jsonb AS payload, result::jsonb AS outcome,
             CASE WHEN pg_input_is_valid(id, 'uuid') THEN id::uuid END AS turn_id
           FROM runs WHERE tenant_id = $1 AND session_id = $2 AND id = ANY($3::text[])
             AND CASE WHEN pg_input_is_valid(request, 'jsonb') THEN request::jsonb#>>'{actor,id}' = ANY($4::text[]) END
         ), saved AS (
           SELECT DISTINCT i.turn_id FROM items i
           WHERE i.tenant_id = $1 AND i.kind IN ('UserMessage', 'SteeringMessage')
             AND i.turn_id = ANY(ARRAY(
               SELECT turn_id FROM eligible
               WHERE turn_user_seq IS NULL
                 AND outcome->>'refusalKind' IN ('claude_code_route_changed', 'claude_code_expired', 'claude_code_unsent')
             ))
         )
         SELECT e.id, e.status,
           CASE WHEN e.turn_user_seq IS NULL AND saved.turn_id IS NULL
               AND e.outcome->>'refusalKind' IN ('claude_code_route_changed', 'claude_code_expired', 'claude_code_unsent')
             THEN COALESCE(e.payload->>'displayText', e.payload->>'text', '') END AS text,
           e.payload->'attachments' AS attachments,
           e.outcome->>'reason' AS reason,
           e.outcome->>'refusalKind' AS "refusalKind"
         FROM eligible e LEFT JOIN saved ON saved.turn_id = e.turn_id`,
        [tenant.id, threadRef, ids, actorIds],
      );
      const live = new Set(
        rows.filter(({ status }) => status === "pending" || status === "running").map(({ id }) => id),
      );
      const drafts = new Map(
        rows.flatMap(({ id, text, attachments, reason, refusalKind }) =>
          typeof text === "string" && (text || (Array.isArray(attachments) && attachments.length))
            ? [
                [
                  String(id),
                  {
                    id: String(id),
                    text,
                    ...(Array.isArray(attachments) && attachments.length
                      ? { attachments: attachments as NonNullable<TurnRequest["attachments"]> }
                      : {}),
                    ...(typeof reason === "string" ? { reason } : {}),
                    routeChanged: refusalKind === "claude_code_route_changed",
                  },
                ] as const,
              ]
            : [],
        ),
      );
      return { settled: ids.filter((id) => !live.has(id)), drafts: ids.flatMap((id) => drafts.get(id) ?? []) };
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
