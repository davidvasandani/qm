import { createPostgresAdvisoryLock } from "../persistence/advisory-lock.ts";
import { rowToRun } from "../runs/run-rows.ts";
import { AUTOMATIC_CLAUDE_CODE_MODEL, CLAUDE_CODE_MODEL } from "../model/claude-code-cli.ts";
import { bumpDurableMapVersion } from "../persistence/durable-map.ts";
import {
  ChatRouteConflict,
  EphemeralChatDiscarded,
  EphemeralChatModeConflict,
  ephemeralDiscardLockKey,
  sessionPrivacyLockKey,
} from "./session-store.ts";
import { ownsWebThread, rosterIds } from "../directory/person.ts";
import { canonicalJson } from "../../cli/src/canonical-json.ts";
import { randomUUID } from "node:crypto";
import { createPgPool, withPgTransaction } from "../persistence/pg-pool.ts";
import { personalScope, type Session, type SessionType, type ScopeId } from "../types.ts";
import type {
  NewSessionPin,
  SessionPin,
  DistinctScope,
  SessionDescendant,
  SessionOrigin,
  SessionRef,
  SessionStore,
  StoreOptions,
} from "./session-store.ts";
import { claimRows, claimThenLoad } from "../tenants/claim.ts";
import { ancestry } from "./session-schema.ts";
import { createSessionSpend } from "./session-spend.ts";
import { createSessionMeetings } from "./session-meetings.ts";
import { createLlmCaptures } from "./llm-captures.ts";
import { createSessionSearch } from "./session-search.ts";
import { createSessionItems, lockSession } from "./session-items.ts";
import { createSessionAdminReads } from "./session-admin-reads.ts";
import { createSessionParticipants, LISTED_SIDE_CHAT, participantSessionsSql } from "./session-participants.ts";
import { LIST_COLUMNS, rowToParticipantSession, rowToSession } from "./session-rows.ts";
import { cronIdOf, sessionOrigin } from "./session-store.ts";
import { authoredUserTurn, TENANT } from "./items.ts";
import { tenantLookup } from "../tenants/lookup.ts";
import { jsonbStringify } from "../util/text.ts";

export function createPostgresSessionStore(connectionString: string, opts: StoreOptions = {}): SessionStore {
  const now = opts.now ?? (() => Date.now());

  async function getMany({
    ids,
    threadRefs,
  }: {
    ids: readonly string[];
    threadRefs: readonly string[];
  }): Promise<Session[]> {
    if (!ids.length && !threadRefs.length) return [];
    return (
      await q("SELECT * FROM sessions WHERE id = ANY($1::text[]) OR thread_ref = ANY($2::text[])", [ids, threadRefs])
    ).map(rowToSession);
  }

  const descendantsOf = async (rootIds: readonly string[]): Promise<SessionDescendant[]> => {
    if (!rootIds.length) return [];
    const rows = await q(
      `WITH RECURSIVE tree(id, root_id, thread_ref) AS (
         SELECT id, parent_session_id, thread_ref FROM sessions WHERE parent_session_id = ANY($1::text[])
         UNION
         SELECT c.id, t.root_id, c.thread_ref FROM tree t
           CROSS JOIN LATERAL (SELECT id, thread_ref FROM sessions WHERE parent_session_id = t.id OFFSET 0) c
       )
       SELECT id, root_id, thread_ref FROM tree`,
      [[...rootIds]],
    );
    return rows.map((r) => ({ id: r.id as string, rootId: r.root_id as string, threadRef: r.thread_ref as string }));
  };

  const db = createPgPool(connectionString);
  const discardLock = createPostgresAdvisoryLock(db);
  const { pool, q } = db;
  const participants = createSessionParticipants(q, db.forTenant);

  return {
    tenantLookup: tenantLookup(db),
    async getOrCreateByThread(threadRef, type, scopeId, channelName, surface, facts, tenant): Promise<Session> {
      const getOrCreate = async (read = q): Promise<Session> => {
        const heal = async (row: Record<string, unknown>): Promise<Session> => {
          const s = rowToSession(row);
          if (facts?.ephemeral && !s.ephemeral) throw new EphemeralChatModeConflict();
          if (channelName && s.channelName !== channelName) {
            await read("UPDATE sessions SET channel_name = $2 WHERE id = $1", [s.id, channelName]);
            s.channelName = channelName;
          }
          const healSurface = !!surface && !s.surface;
          const healFire = facts?.fireAndForget === true && !s.fireAndForget;
          if (healSurface || healFire) {
            const [healed] = await read(
              "UPDATE sessions SET surface = COALESCE(surface, $2), fire_and_forget = fire_and_forget OR ($3 AND type = 'dm') WHERE id = $1 RETURNING fire_and_forget",
              [s.id, surface ?? null, healFire],
            );
            if (healSurface) s.surface = surface;
            if (healed?.fire_and_forget === true) s.fireAndForget = true;
          }
          if (facts?.surfaceBinding && !s.surfaceBinding) {
            await read("UPDATE sessions SET slack_binding = $2::jsonb WHERE id = $1 AND slack_binding IS NULL", [
              s.id,
              JSON.stringify(facts.surfaceBinding),
            ]);
            s.surfaceBinding = facts.surfaceBinding;
          }
          if (facts?.context && canonicalJson(s.spawnMeta) !== canonicalJson(facts.context)) {
            const [healed] = await read("UPDATE sessions SET spawn_meta = $2 WHERE id = $1 RETURNING bot_work", [
              s.id,
              JSON.stringify(facts.context),
            ]);
            s.spawnMeta = facts.context;
            if (healed?.bot_work === true) s.botWork = true;
            else delete s.botWork;
          }
          return s;
        };
        const existing = await read("SELECT * FROM sessions WHERE thread_ref = $1", [threadRef]);
        if (existing[0]) return heal(existing[0]);
        const session: Session = {
          id: randomUUID(),
          type,
          scopeId,
          threadRef,
          createdAt: now(),
          ...(channelName ? { channelName } : {}),
          ...(surface ? { surface } : {}),
        };
        const rows = await read(
          "INSERT INTO sessions(id, type, scope_id, thread_ref, created_at, channel_name, surface, last_activity, messages, turns, origin, origin_id, ephemeral, fire_and_forget, claude_code_chat) VALUES ($1,$2,$3,$4,$5,$6,$7,$5,0,0,$8,$9,$10,$11,$12) ON CONFLICT (tenant_id, thread_ref) DO UPDATE SET surface = COALESCE(sessions.surface, EXCLUDED.surface) RETURNING *",
          [
            session.id,
            session.type,
            session.scopeId,
            session.threadRef,
            session.createdAt,
            channelName ?? null,
            surface ?? null,
            sessionOrigin(threadRef),
            cronIdOf(threadRef),
            facts?.ephemeral === true,
            facts?.fireAndForget === true,
            facts?.claudeCodeChat ?? null,
          ],
        );
        return heal(rows[0]!);
      };
      if (!facts?.ephemeral) return getOrCreate();
      if (!tenant) throw new Error("Creating a Hidden Chat requires a tenant.");
      return discardLock.withLock(ephemeralDiscardLockKey(tenant.id, threadRef), () =>
        db.forTenant(tenant).transaction(async (client) => {
          const discarded = await client.query(
            "SELECT 1 FROM ephemeral_chat_discards WHERE tenant_id = $1 AND thread_ref = $2",
            [tenant.id, threadRef],
          );
          if (discarded.rowCount) throw new EphemeralChatDiscarded();
          const session = await getOrCreate(async (sql, params) => (await client.query(sql, params)).rows);
          const owner = facts.ephemeralOwner;
          if (
            owner &&
            session.type === "dm" &&
            session.surface === "web" &&
            session.scopeId === personalScope(owner) &&
            ownsWebThread(threadRef, owner)
          ) {
            await client.query(
              `INSERT INTO participants (tenant_id, session_id, principal_id) VALUES ($1, $2, $3)
               ON CONFLICT (tenant_id, session_id, principal_id) DO NOTHING`,
              [tenant.id, session.id, owner],
            );
          }
          return session;
        }),
      );
    },

    async ensureWebHomes(homes): Promise<Map<string, string>> {
      if (!homes.length) return new Map();
      const unique = new Map<string, { threadRef: string; scopeId: ScopeId; principalId: string }>();
      for (const home of homes) if (!unique.has(home.threadRef)) unique.set(home.threadRef, home);
      const rows = [...unique.values()]
        .sort((a, b) => {
          if (a.threadRef < b.threadRef) return -1;
          return a.threadRef > b.threadRef ? 1 : 0;
        })
        .map(({ threadRef, scopeId, principalId }) => ({
          id: randomUUID(),
          thread_ref: threadRef,
          scope_id: scopeId,
          principal_id: principalId,
          origin: sessionOrigin(threadRef),
          origin_id: cronIdOf(threadRef) ?? null,
        }));
      await q(
        `WITH input AS (
           SELECT id, thread_ref, scope_id, principal_id, origin, origin_id
           FROM jsonb_to_recordset($1::jsonb) AS x(id text, thread_ref text, scope_id text, principal_id text, origin text, origin_id text)
         ),
         existing AS (
           SELECT id, thread_ref, surface
           FROM sessions
           WHERE thread_ref IN (SELECT thread_ref FROM input)
         ),
         healed AS (
           UPDATE sessions
           SET surface = 'web'
           WHERE id IN (SELECT id FROM existing WHERE surface IS NULL)
         ),
         inserted AS (
           INSERT INTO sessions(id, type, scope_id, thread_ref, created_at, surface, last_activity, messages, turns, origin, origin_id, ephemeral, fire_and_forget)
           SELECT i.id, 'dm', i.scope_id, i.thread_ref, $2, 'web', $2, 0, 0, i.origin, i.origin_id, false, false
           FROM input i
           WHERE NOT EXISTS (SELECT 1 FROM existing e WHERE e.thread_ref = i.thread_ref)
           ON CONFLICT (tenant_id, thread_ref) DO UPDATE
             SET surface = COALESCE(sessions.surface, EXCLUDED.surface)
           RETURNING id, thread_ref
         ),
         resolved AS (
           SELECT id, thread_ref FROM existing
           UNION ALL
           SELECT id, thread_ref FROM inserted
         ),
         linked AS (
           INSERT INTO participants(session_id, principal_id, title)
           SELECT r.id, i.principal_id, NULL
           FROM resolved r
           JOIN input i ON i.thread_ref = r.thread_ref
           ON CONFLICT (tenant_id, session_id, principal_id) DO NOTHING
         )
         SELECT thread_ref FROM resolved`,
        [jsonbStringify(rows), now()],
      );
      return new Map(homes.map(({ principalId, threadRef }) => [principalId, threadRef]));
    },

    getMany,
    async getByThread(threadRef): Promise<Session | null> {
      return (await getMany({ ids: [], threadRefs: [threadRef] }))[0] ?? null;
    },

    async get(id): Promise<Session | null> {
      return (await getMany({ ids: [id], threadRefs: [] }))[0] ?? null;
    },

    async updateTitle(sessionId, title): Promise<void> {
      await q("UPDATE sessions SET title = $2 WHERE id = $1", [sessionId, title]);
    },

    async sideChatsOf(sessionId, principalId) {
      const forks = `s.forked_from_session_id = $${principalId === undefined ? 1 : 2} AND s.side_chat IS NOT NULL`;
      const asked = `EXISTS (SELECT 1 FROM items i WHERE i.tenant_id = ${TENANT} AND i.session_id = s.id
           AND i.seq > s.fork_boundary_seq AND i.kind = 'UserMessage')`;
      const queued = `EXISTS (SELECT 1 FROM runs r WHERE r.tenant_id = ${TENANT} AND r.session_id = s.thread_ref
           AND r.status IN ('pending', 'running'))`;
      const rows = await q(
        principalId === undefined
          ? `SELECT s.* FROM sessions s WHERE ${forks} AND ${asked} ORDER BY s.created_at`
          : participantSessionsSql(` AND ${forks} AND (${asked} OR ${queued}) ORDER BY s.created_at`, undefined, "$3"),
        principalId === undefined ? [sessionId] : [rosterIds(principalId), sessionId, personalScope(principalId)],
      );
      return rows.map(principalId === undefined ? rowToSession : rowToParticipantSession);
    },

    async forkOrigin(tenant, sessionId): Promise<Session | null> {
      const rows = await db.forTenant(tenant).q(
        `WITH RECURSIVE chain(id, source_id) AS (
           SELECT id, forked_from_session_id FROM sessions WHERE tenant_id = $1 AND id = $2
           UNION
           SELECT s.id, s.forked_from_session_id FROM chain c JOIN sessions s ON s.tenant_id = $1 AND s.id = c.source_id
         )
         SELECT s.* FROM chain c JOIN sessions s ON s.tenant_id = $1 AND s.id = c.id
          WHERE NOT EXISTS (SELECT 1 FROM chain source WHERE source.id = c.source_id)`,
        [tenant.id, sessionId],
      );
      return rows[0] ? rowToSession(rows[0]) : null;
    },

    async updateSideChat(sessionId, patch) {
      await q("UPDATE sessions SET side_chat = side_chat || $2::jsonb WHERE id = $1 AND side_chat IS NOT NULL", [
        sessionId,
        JSON.stringify(patch),
      ]);
    },

    async updateForkProvenance(sessionId, provenance): Promise<void> {
      await q(
        "UPDATE sessions SET forked_from_session_id = $2, forked_from_title = $3, fork_boundary_seq = $4, side_chat = $5 WHERE id = $1",
        [
          sessionId,
          provenance.forkedFrom.sessionId,
          provenance.forkedFrom.title ?? null,
          provenance.forkBoundarySeq,
          provenance.sideChat ? JSON.stringify(provenance.sideChat) : null,
        ],
      );
    },

    async setParentSession(sessionId, parentSessionId): Promise<void> {
      await q("UPDATE sessions SET parent_session_id = $2 WHERE id = $1", [sessionId, parentSessionId]);
    },

    async setSpawnMeta(sessionId, meta): Promise<void> {
      await q("UPDATE sessions SET spawn_meta = $2 WHERE id = $1", [sessionId, JSON.stringify(meta)]);
    },

    async setRuntime(sessionId, runtime): Promise<void> {
      await q("UPDATE sessions SET runtime = $2::jsonb WHERE id = $1 AND runtime IS DISTINCT FROM $2::jsonb", [
        sessionId,
        JSON.stringify(runtime),
      ]);
    },

    async setPersona(sessionId, personaId): Promise<void> {
      const [result] = await q(
        `WITH target AS MATERIALIZED (
           SELECT id, claude_code_chat, type, surface FROM sessions WHERE id = $1 FOR NO KEY UPDATE
         ), updated AS (
           UPDATE sessions s SET persona_id = $2 FROM target
           WHERE s.id = target.id AND
             ($2::text IS NULL OR target.claude_code_chat IS DISTINCT FROM true
               OR target.type <> 'dm' OR target.surface <> 'web')
           RETURNING s.id
         )
         SELECT EXISTS(SELECT FROM target) AND NOT EXISTS(SELECT FROM updated) AS conflict`,
        [sessionId, personaId],
      );
      if (result?.conflict) throw new ChatRouteConflict();
    },

    async personasOfThreads(threadRefs): Promise<Map<string, Set<string>>> {
      const found = new Map<string, Set<string>>();
      if (!threadRefs.length) return found;
      const rows = await q(
        "SELECT DISTINCT thread_ref, persona_id FROM sessions WHERE thread_ref = ANY($1::text[]) AND persona_id IS NOT NULL",
        [threadRefs],
      );
      for (const r of rows) {
        const ref = r.thread_ref as string;
        found.set(ref, (found.get(ref) ?? new Set()).add(r.persona_id as string));
      }
      return found;
    },

    async endedInFailure(sessionIds): Promise<Set<string>> {
      if (!sessionIds.length) return new Set();
      const rows = await q(
        `SELECT ids.id FROM unnest($1::text[]) AS ids(id)
         CROSS JOIN LATERAL (
           SELECT kind FROM items WHERE tenant_id = ${TENANT} AND session_id = ids.id ORDER BY seq DESC LIMIT 1
         ) last
         WHERE last.kind = 'Error'`,
        [[...new Set(sessionIds)]],
      );
      return new Set(rows.map((row) => row.id as string));
    },

    async childrenOf(parentSessionId): Promise<Session[]> {
      const rows = await q("SELECT * FROM sessions WHERE parent_session_id = $1 ORDER BY created_at", [
        parentSessionId,
      ]);
      return rows.map(rowToSession);
    },

    async dependentsOf(tenant, sessionId) {
      const rows = await db.forTenant(tenant).q(
        `WITH RECURSIVE tree(id, thread_ref) AS (
           VALUES ($2::text, NULL::text)
           UNION
           SELECT c.id, c.thread_ref FROM tree t CROSS JOIN LATERAL (
             SELECT id, thread_ref FROM sessions WHERE tenant_id = $1 AND parent_session_id = t.id
             UNION ALL
             SELECT s.id, s.thread_ref FROM sessions s
              WHERE s.tenant_id = $1 AND s.forked_from_session_id = t.id AND NOT ${LISTED_SIDE_CHAT}
           ) c
         )
         SELECT id, thread_ref FROM tree WHERE thread_ref IS NOT NULL`,
        [tenant.id, sessionId],
      );
      return rows.map((r) => ({ id: r.id as string, threadRef: r.thread_ref as string }));
    },

    async shareChat(tenant, rosterFrom, sessionIds, memberIds, scopeId, spawnMeta, requests) {
      return db.forTenant(tenant).transaction(async (client) => {
        let refused: ReturnType<typeof rowToRun>[] = [];
        if (rosterFrom) {
          const locks = [...new Set([rosterFrom, ...sessionIds])]
            .sort()
            .map((id) => sessionPrivacyLockKey(tenant.id, id));
          await client.query(
            `SELECT pg_advisory_xact_lock(hashtextextended(key, 0))
             FROM (SELECT key FROM unnest($1::text[]) WITH ORDINALITY AS locks(key, position)
                   ORDER BY position OFFSET 0) ordered`,
            [locks],
          );
          if (requests?.size) {
            const { rows } = await client.query(
              `WITH refused AS (
                 UPDATE runs SET status = 'done', finished_at = $3,
                   result = jsonb_strip_nulls(jsonb_build_object(
                     'status', 'refused',
                     'refusalKind', CASE WHEN request::jsonb->'approval' IS NULL AND NOT qm_run_saved_chat_input(runs) THEN 'claude_code_route_changed' END,
                     'reason', 'This chat is shared. Start a personal chat to send using Claude Code.'
                   ))::text
                 WHERE tenant_id = $1 AND session_id = ANY($2::text[]) AND status = 'pending'
                   AND (request::jsonb->>'model' = 'claude-code' OR
                     (request::jsonb->>'model' = 'claude-code:auto' AND
                       (request::jsonb->'approval' IS NOT NULL OR qm_run_saved_chat_input(runs))))
                 RETURNING *
               )
               SELECT refused.*, pg_notify('qm_run_available', to_json(encode(sha256(convert_to(session_id, 'UTF8')), 'hex'))::text)
               FROM refused`,
              [tenant.id, [...requests.keys()], Date.now()],
            );
            refused = rows.map(rowToRun);
            await client.query(
              `UPDATE runs r SET request = (
           CASE WHEN r.status = 'pending'
              AND r.request::jsonb->>'model' = 'claude-code:auto'
              AND r.request::jsonb->'approval' IS NULL
              AND NOT qm_run_saved_chat_input(r)
              AND m.request::jsonb#>>'{conversation,kind}' = 'group'
             THEN ((r.request::jsonb - 'model') || m.request::jsonb)
               || CASE WHEN r.request::jsonb->>'claudeCodeFallbackModel' IS NULL THEN jsonb_build_object('claudeCodeFallbackModel', NULL::text)
                       ELSE jsonb_build_object('model', r.request::jsonb->>'claudeCodeFallbackModel') END
             ELSE r.request::jsonb || m.request::jsonb
           END
         )::text
           FROM unnest($2::text[], $3::text[]) AS m(thread_ref, request)
          WHERE r.tenant_id = $1 AND r.session_id = m.thread_ref AND r.status IN ('pending', 'running')
            AND r.request::jsonb->>'model' IS DISTINCT FROM 'claude-code'
            AND NOT (r.status = 'pending' AND COALESCE(r.request::jsonb->>'model' = 'claude-code:auto', false)
              AND qm_run_saved_chat_input(r))`,
              [tenant.id, [...requests.keys()], [...requests.values()].map((request) => jsonbStringify(request))],
            );
          }
          const privateInput = `tenant_id = $1 AND lower(json->>'sessionId') = ANY($2::text[])
            AND json->>'kind' = 'input' AND json#>>'{request,model}' = ANY($3::text[])`;
          const approvalParams = [
            tenant.id,
            sessionIds.map((id) => id.toLowerCase()),
            [CLAUDE_CODE_MODEL, AUTOMATIC_CLAUDE_CODE_MODEL],
          ];
          const pending = await client.query(`SELECT 1 FROM approvals WHERE ${privateInput} LIMIT 1`, approvalParams);
          if (pending.rowCount) {
            await bumpDurableMapVersion(client, "approvals");
            await client.query(`DELETE FROM approvals WHERE ${privateInput}`, approvalParams);
          }
        }
        await client.query(
          `WITH moved AS (
           UPDATE sessions s
              SET type = 'group', fire_and_forget = false, scope_id = $4, spawn_meta = COALESCE(m.meta, s.spawn_meta)
             FROM unnest($3::text[], $5::text[]) AS m(id, meta)
            WHERE s.tenant_id = $1 AND s.id = m.id
           RETURNING s.id
         ), roster AS (
           SELECT principal_id FROM participants WHERE tenant_id = $1 AND session_id = $2
           UNION SELECT unnest($6::text[])
         )
         INSERT INTO participants(tenant_id, session_id, principal_id)
         SELECT $1, moved.id, roster.principal_id FROM moved CROSS JOIN roster
         ON CONFLICT (tenant_id, session_id, principal_id) DO NOTHING`,
          [
            tenant.id,
            rosterFrom,
            [...sessionIds],
            scopeId,
            sessionIds.map((id) => {
              const meta = spawnMeta.get(id);
              return meta ? JSON.stringify(meta) : null;
            }),
            [...memberIds],
          ],
        );
        return refused;
      });
    },

    unshareChat: (tenant, sessionIds, memberId) => participants.removeParticipants(sessionIds, [memberId], tenant),

    async deleteSession(sessionId): Promise<void> {
      await withPgTransaction(await pool(), async (client) => {
        await lockSession(client, sessionId);
        await client.query("DELETE FROM session_llm_requests WHERE session_id = $1", [sessionId]);
        await client.query("DELETE FROM participants WHERE session_id = $1", [sessionId]);
        await client.query("DELETE FROM session_pins WHERE session_id = $1", [sessionId]);
        const approvalsForSession = `tenant_id = ${TENANT} AND lower(json->>'sessionId') = lower($1)`;
        if (
          (await client.query(`SELECT 1 FROM approvals WHERE ${approvalsForSession} LIMIT 1`, [sessionId])).rowCount
        ) {
          await bumpDurableMapVersion(client, "approvals");
          await client.query(`DELETE FROM approvals WHERE ${approvalsForSession}`, [sessionId]);
        }
        await client.query("DELETE FROM sessions WHERE id = $1", [sessionId]);
      });
    },

    async reapDiscardedEphemeralRuns(cutoffMs, limit) {
      const now = Date.now();
      const removed = await claimThenLoad(
        () => claimRows(db, "claim_discarded_ephemeral_run_candidates", [cutoffMs, now, limit]),
        async (ids, tenant) =>
          (
            await db.forTenant(tenant).q(
              `WITH removed AS (
                 DELETE FROM runs r USING ephemeral_chat_discards d
                 WHERE r.tenant_id = $1 AND r.id = ANY($2::text[])
                   AND r.request::jsonb->>'ephemeral' = 'true'
                   AND d.tenant_id = r.tenant_id AND d.thread_ref = r.session_id
                   AND (r.status IN ('pending', 'done', 'failed') OR
                     (d.discarded_at < $3 AND r.status = 'running' AND r.lease_expires_at <= $4))
                 RETURNING r.tenant_id, r.id
               ), signals AS (
                 DELETE FROM run_signals s USING removed r WHERE s.tenant_id = r.tenant_id AND s.run_id = r.id
               ), activity AS (
                 DELETE FROM run_activity a USING removed r
                 WHERE a.tenant_id = r.tenant_id AND a.run_id = r.id
               )
               SELECT id FROM removed`,
              [tenant.id, ids, cutoffMs, now],
            )
          ).map((row) => ({ id: String(row.id) })),
      );
      return removed.length;
    },

    async reapExpiredEphemeralAdmissions(limit) {
      const cutoff = now();
      const removed = await claimThenLoad(
        () => claimRows(db, "claim_expired_ephemeral_admissions", [cutoff, limit]),
        async (ids, tenant) =>
          (
            await db.forTenant(tenant).q(
              `DELETE FROM ephemeral_chat_admissions WHERE tenant_id = $1 AND thread_ref = ANY($2::text[])
               AND expires_at <= $3 RETURNING thread_ref AS id`,
              [tenant.id, ids, cutoff],
            )
          ).map((row) => ({ id: String(row.id) })),
      );
      return removed.length;
    },

    async reapExpiredEphemeralDiscards(cutoff, limit) {
      const pruneBefore = Math.min(cutoff, now() - 86_400_000);
      const removed = await claimThenLoad(
        () => claimRows(db, "claim_ephemeral_discard_prune_candidates", [pruneBefore, limit]),
        async (ids, tenant) =>
          (
            await db.forTenant(tenant).q(
              `DELETE FROM ephemeral_chat_discards d
               WHERE d.tenant_id = $1 AND d.thread_ref = ANY($2::text[]) AND d.discarded_at < $3
                 AND NOT EXISTS (
                   SELECT 1 FROM sessions s WHERE s.tenant_id = d.tenant_id AND s.thread_ref = d.thread_ref
                     AND s.ephemeral
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM runs r WHERE r.tenant_id = d.tenant_id AND r.session_id = d.thread_ref
                     AND r.request::jsonb->>'ephemeral' = 'true'
                 )
               RETURNING thread_ref AS id`,
              [tenant.id, ids, pruneBefore],
            )
          ).map((row) => ({ id: String(row.id) })),
      );
      return removed.length;
    },

    async claimExpiredEphemeral(cutoff, limit = 100, afterId = "") {
      return claimRows(db, "claim_expired_ephemeral_sessions", [cutoff, limit, afterId]);
    },

    async reserveEphemeralAdmission(tenant, threadRef, principalId) {
      return db.forTenant(tenant).transaction(async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          JSON.stringify(["ephemeral-admission", tenant.id, principalId]),
        ]);
        const issuedAt = now();
        await client.query(
          "DELETE FROM ephemeral_chat_admissions WHERE tenant_id = $1 AND principal_id = $2 AND expires_at <= $3",
          [tenant.id, principalId, issuedAt],
        );
        const existing = await client.query(
          `UPDATE ephemeral_chat_admissions SET expires_at = $4
           WHERE tenant_id = $1 AND thread_ref = $2 AND principal_id = $3 RETURNING thread_ref`,
          [tenant.id, threadRef, principalId, issuedAt + 60_000],
        );
        if (existing.rowCount) return true;
        const inserted = await client.query(
          `INSERT INTO ephemeral_chat_admissions(tenant_id, thread_ref, principal_id, expires_at)
           SELECT $1, $2, $3, $4
           WHERE (SELECT count(*) FROM ephemeral_chat_admissions WHERE tenant_id = $1 AND principal_id = $3) < 100
           ON CONFLICT (tenant_id, thread_ref) DO NOTHING
           RETURNING thread_ref`,
          [tenant.id, threadRef, principalId, issuedAt + 60_000],
        );
        return Boolean(inserted.rowCount);
      });
    },

    async hasEphemeralAdmission(tenant, threadRef, principalId) {
      const rows = await db.forTenant(tenant).q(
        `SELECT 1 FROM ephemeral_chat_admissions
         WHERE tenant_id = $1 AND thread_ref = $2 AND principal_id = $3 AND expires_at > $4`,
        [tenant.id, threadRef, principalId, now()],
      );
      return rows.length > 0;
    },

    async recordEphemeralDiscardAndAbort(tenant, threadRef, actorIds) {
      await db.forTenant(tenant).q(
        `WITH discard AS (
           INSERT INTO ephemeral_chat_discards(tenant_id, thread_ref, discarded_at) VALUES ($1,$2,$3)
           ON CONFLICT (tenant_id, thread_ref) DO UPDATE SET discarded_at = excluded.discarded_at
           RETURNING tenant_id, thread_ref
         ), aborted AS (
           INSERT INTO run_signals (tenant_id, run_id, kind, created_at, dedupe_key)
           SELECT r.tenant_id, r.id, 'abort', $3, 'hidden-chat-discard:' || r.id
           FROM discard d JOIN runs r ON r.tenant_id = d.tenant_id AND r.session_id = d.thread_ref
           WHERE r.status IN ('pending', 'running') AND r.request::jsonb->>'ephemeral' = 'true'
             AND ($4::text[] IS NULL OR r.request::jsonb#>>'{actor,id}' = ANY($4::text[]))
           ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
           RETURNING run_id
         )
         SELECT pg_notify('run_signals', run_id) FROM aborted`,
        [tenant.id, threadRef, now(), actorIds ?? null],
      );
    },

    async wasEphemeralDiscarded(tenant, threadRef) {
      const rows = await db
        .forTenant(tenant)
        .q("SELECT 1 FROM ephemeral_chat_discards WHERE tenant_id = $1 AND thread_ref = $2", [tenant.id, threadRef]);
      return rows.length > 0;
    },

    async canPurgeExpiredEphemeral(tenant, sessionId, threadRef, cutoff) {
      const rows = await db.forTenant(tenant).q(
        `SELECT 1 FROM sessions s WHERE s.tenant_id = $1 AND s.id = $2 AND s.thread_ref = $3 AND s.ephemeral
          AND (COALESCE(s.last_activity, s.created_at) < $4 OR EXISTS (
            SELECT 1 FROM ephemeral_chat_discards d WHERE d.tenant_id = s.tenant_id AND d.thread_ref = s.thread_ref
          ))
          AND NOT EXISTS (
            SELECT 1 FROM runs r WHERE r.tenant_id = s.tenant_id AND r.session_id = s.thread_ref
              AND r.status IN ('pending', 'running')
          )`,
        [tenant.id, sessionId, threadRef, cutoff],
      );
      return rows.length > 0;
    },

    async deleteSessionIfEmpty(sessionId): Promise<boolean> {
      return withPgTransaction(await pool(), async (client) => {
        await lockSession(client, sessionId);
        const gone = await client.query(
          `DELETE FROM sessions
            WHERE id = $1
              AND NOT EXISTS (SELECT 1 FROM items WHERE tenant_id = ${TENANT} AND session_id = $1)`,
          [sessionId],
        );
        if (gone.rowCount === 0) return false;
        await client.query("DELETE FROM session_llm_requests WHERE session_id = $1", [sessionId]);
        await client.query("DELETE FROM participants WHERE session_id = $1", [sessionId]);
        await client.query("DELETE FROM session_pins WHERE session_id = $1", [sessionId]);
        return true;
      });
    },

    async descendantsOf(rootIds): Promise<SessionDescendant[]> {
      return descendantsOf(rootIds);
    },

    async inheritedOrigin(session): Promise<SessionOrigin> {
      const rows = await q(
        `WITH RECURSIVE ${ancestry("s.id = $1")} SELECT origin FROM ancestry ORDER BY cardinality(path) DESC LIMIT 1`,
        [session.id],
      );
      return (rows[0]?.origin as SessionOrigin | undefined) ?? "conversation";
    },

    async listDescendantsForParticipant(rootId, principalId, limit): Promise<Session[]> {
      const ids = (await descendantsOf([rootId])).map((d) => d.id).slice(0, Math.max(0, Math.floor(limit)));
      if (!ids.length) return [];
      const rows = await q(
        participantSessionsSql(" AND s.id = ANY($2::text[])", LIST_COLUMNS, "$3") + " ORDER BY s.created_at, s.id",
        [rosterIds(principalId), ids, personalScope(principalId)],
      );
      return rows.map(rowToParticipantSession);
    },

    async sameScopeAncestors(threadRefs) {
      const rows = await q(
        `WITH RECURSIVE up(leaf_scope, id, scope_id, parent_id, depth, path) AS (
           SELECT l.scope_id, p.id, p.scope_id, p.parent_session_id, 1, ARRAY[l.id, p.id]
             FROM sessions l JOIN sessions p ON p.id = l.parent_session_id AND p.id <> l.id WHERE l.thread_ref = ANY($1::text[])
           UNION ALL
           SELECT u.leaf_scope, p.id, p.scope_id, p.parent_session_id, u.depth + 1, u.path || p.id FROM up u
             CROSS JOIN LATERAL (SELECT * FROM sessions WHERE id = u.parent_id OFFSET 0) p WHERE NOT p.id = ANY(u.path)
         ), hits AS (SELECT id, min(depth) AS depth FROM up WHERE scope_id = leaf_scope GROUP BY id)
         SELECT s.* FROM hits JOIN sessions s ON s.id = hits.id ORDER BY hits.depth, s.id`,
        [[...threadRefs]],
      );
      return rows.map(rowToSession);
    },

    async addPin(sessionId, pin: NewSessionPin, maxPins?: number): Promise<SessionPin | null> {
      const rec: SessionPin = { ...pin, id: randomUUID(), sessionId, createdAt: now() };
      return withPgTransaction(await pool(), async (client) => {
        await lockSession(client, sessionId);
        const inserted = await client.query(
          `INSERT INTO session_pins(id, session_id, text, entry_seq, added_by, created_at)
           SELECT $1, $2, $3, $4, $5, $6
            WHERE EXISTS (SELECT 1 FROM sessions WHERE id = $2)
              AND ($7::int IS NULL OR (SELECT COUNT(*) FROM session_pins WHERE session_id = $2) < $7)
           RETURNING id`,
          [rec.id, sessionId, rec.text ?? null, rec.entrySeq ?? null, rec.addedBy, rec.createdAt, maxPins ?? null],
        );
        return inserted.rowCount ? rec : null;
      });
    },

    async listPins(sessionId): Promise<SessionPin[]> {
      const rows = await q(
        "SELECT id, session_id, text, entry_seq, added_by, created_at FROM session_pins WHERE session_id = $1 ORDER BY created_at ASC, id ASC",
        [sessionId],
      );
      return rows.map((r) => ({
        id: r.id as string,
        sessionId: r.session_id as string,
        ...(r.text != null ? { text: r.text as string } : {}),
        ...(r.entry_seq != null ? { entrySeq: Number(r.entry_seq) } : {}),
        addedBy: r.added_by as string,
        createdAt: Number(r.created_at),
      }));
    },

    async removePin(sessionId, pinId): Promise<boolean> {
      const res = await q("DELETE FROM session_pins WHERE session_id = $1 AND id = $2 RETURNING id", [
        sessionId,
        pinId,
      ]);
      return res.length > 0;
    },

    async listByScope(scope): Promise<Session[]> {
      const rows = await q(
        "SELECT * FROM sessions WHERE scope_id = $1 AND NOT ephemeral ORDER BY created_at DESC, id DESC",
        [scope],
      );
      return rows.map(rowToSession);
    },

    async scopeHasSessions(scope): Promise<boolean> {
      const rows = await q("SELECT EXISTS(SELECT 1 FROM sessions WHERE scope_id = $1 AND NOT ephemeral) AS present", [
        scope,
      ]);
      return Boolean(rows[0]?.present);
    },

    async personHasAuthoredTurns(tenant, principalIds): Promise<boolean> {
      const rows = await db.forTenant(tenant).q(
        `SELECT EXISTS(SELECT 1 FROM items
                        WHERE tenant_id = $1 AND author = ANY($2) AND ${authoredUserTurn("items")}) AS present`,
        [tenant.id, principalIds],
      );
      return Boolean(rows[0]?.present);
    },

    async personHasSentWebMessage(tenant, principalIds): Promise<boolean> {
      const rows = await db.forTenant(tenant).q(
        `SELECT EXISTS(SELECT 1 FROM items i JOIN sessions s ON s.id = i.session_id AND s.surface = 'web'
                        WHERE i.tenant_id = $1 AND i.author = ANY($2) AND ${authoredUserTurn("i")}
                          AND i.hidden IS DISTINCT FROM true AND i.body->>'speakerId' = i.author) AS present`,
        [tenant.id, principalIds],
      );
      return Boolean(rows[0]?.present);
    },

    async hasPinnedClaudeCodeChat(tenant, scope) {
      const [row] = await db.forTenant(tenant).q(
        `SELECT EXISTS(SELECT 1 FROM sessions
          WHERE tenant_id = $1 AND scope_id = $2 AND type = 'dm' AND claude_code_chat IS TRUE AND NOT ephemeral) AS present`,
        [tenant.id, scope],
      );
      return row?.present === true;
    },

    async sessionsByThreadRefs(threadRefs): Promise<SessionRef[]> {
      if (threadRefs.length === 0) return [];
      const rows = await q("SELECT id, thread_ref, scope_id, type, title FROM sessions WHERE thread_ref = ANY($1)", [
        [...new Set(threadRefs)],
      ]);
      return rows.map((r) => ({
        id: r.id as string,
        threadRef: r.thread_ref as string,
        scopeId: r.scope_id as ScopeId,
        type: r.type as SessionType,
        title: (r.title as string | null) ?? null,
      }));
    },

    async distinctScopes(): Promise<DistinctScope[]> {
      const rows = await q("SELECT scope_id, MAX(channel_name) AS channel_name FROM sessions GROUP BY scope_id");
      return rows.map((r) => ({
        scopeId: r.scope_id as ScopeId,
        ...(r.channel_name != null ? { channelName: r.channel_name as string } : {}),
      }));
    },

    ...createSessionSearch(q),
    ...createLlmCaptures({ db, now }),
    ...createSessionItems({ db, now }),
    ...participants,
    ...createSessionAdminReads(q),
    ...createSessionSpend({ db, now }),
    ...createSessionMeetings(db),
  };
}
