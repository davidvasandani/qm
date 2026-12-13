import type { PoolClient } from "pg";
import { isPrivateClaudeCodeChat } from "../model/claude-code-scope.ts";
import { claudeCodeDisplayReply, type Item } from "../sessions/items.ts";
import { rowToSession } from "../sessions/session-rows.ts";
import { sessionPrivacyLockKey } from "../sessions/session-store.ts";
import { personalScope, type TurnResult } from "../types.ts";
import type { Run } from "./run-store.ts";

export async function recoverSavedClaudeReply(
  client: PoolClient,
  tenantId: string,
  run: Run,
): Promise<TurnResult | "missing" | "contended"> {
  const {
    rows: [saved],
  } = await client.query<{
    session_id: string;
    seq: string;
    text: string | null;
    body: Item["body"];
    user_seq: string | null;
    kind: "Stop" | "AgentMessage";
    acquired: boolean;
  }>(
    `WITH saved AS MATERIALIZED (
       SELECT i.session_id, i.seq, i.text, i.body, input.seq AS user_seq, i.kind
       FROM items i
       LEFT JOIN qm_saved_chat_input_entries($1, ARRAY[$2::uuid]) input ON input.turn_id = i.turn_id
       WHERE i.tenant_id = $1 AND i.turn_id = $2
         AND (i.kind = 'Stop' OR (i.kind = 'AgentMessage' AND i.variant IS NULL AND i.body->>'model' = 'claude-code'))
       ORDER BY (i.kind = 'Stop') DESC, i.seq DESC LIMIT 1
     )
     SELECT saved.*, CASE WHEN kind <> 'Stop' AND text IS NOT NULL
       THEN pg_try_advisory_xact_lock(hashtextextended($3::text || session_id, 0)) ELSE false END AS acquired
     FROM saved`,
    [tenantId, run.id, sessionPrivacyLockKey(tenantId, "")],
  );
  if (saved?.kind === "Stop") return { status: "silent", sessionId: saved.session_id, stopped: true };
  if (!saved || saved.text === null) return "missing";
  if (!saved.acquired) return "contended";
  const {
    rows: [current],
  } = await client.query(
    `SELECT s.*, ARRAY(SELECT p.principal_id FROM participants p
       WHERE p.tenant_id = s.tenant_id AND p.session_id = s.id) AS recovery_participants
     FROM sessions s WHERE s.tenant_id = $1 AND s.id = $2`,
    [tenantId, saved.session_id],
  );
  const actorId = run.request.actor.id;
  if (
    !current ||
    !isPrivateClaudeCodeChat(rowToSession(current), personalScope(actorId), actorId, current.recovery_participants)
  ) {
    return {
      status: "refused",
      sessionId: saved.session_id,
      reason: "Claude Code requires a private personal chat.",
    };
  }
  const userSeq = run.turnUserSeq ?? (saved.user_seq === null ? null : Number(saved.user_seq));
  return {
    status: "ok",
    sessionId: saved.session_id,
    reply: claudeCodeDisplayReply({ body: saved.body, text: saved.text }),
    sourceAssistantEntrySeq: Number(saved.seq),
    ...(userSeq === null ? {} : { sourceUserSeq: userSeq }),
  };
}
