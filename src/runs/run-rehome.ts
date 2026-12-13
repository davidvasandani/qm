import { CLAUDE_CODE_SHARED_CHAT_REASON } from "../model/claude-code-scope.ts";
import { NOTIFY_SESSION_AVAILABLE } from "./run-watch.ts";
import type { PoolClient } from "pg";
import type { Tenant } from "../tenants/context.ts";
import { jsonbStringify } from "../util/text.ts";
import { rowToRun } from "./run-rows.ts";
import type { RehomedRequest, Run } from "./run-store.ts";

export async function rehomeSharedChatRuns(
  client: PoolClient,
  tenant: Tenant,
  requests: ReadonlyMap<string, RehomedRequest>,
): Promise<Run[]> {
  const threadRefs = [...requests.keys()];
  const unreadable = await client.query(
    `SELECT 1 FROM runs WHERE tenant_id = $1 AND session_id = ANY($2::text[])
     AND status IN ('pending', 'running') AND NOT pg_input_is_valid(request, 'jsonb')
     LIMIT 1`,
    [tenant.id, threadRefs],
  );
  if (unreadable.rowCount) throw new Error("Cannot share a chat with an unreadable active run request.");
  const { rows } = await client.query(
    `WITH refused AS (
       UPDATE runs SET status = 'done', finished_at = $3,
         result = jsonb_strip_nulls(jsonb_build_object(
           'status', 'refused',
           'refusalKind', CASE WHEN request::jsonb->'approval' IS NULL AND NOT qm_run_saved_chat_input(runs) THEN 'claude_code_route_changed' END,
           'reason', $4::text
         ))::text
       WHERE tenant_id = $1 AND session_id = ANY($2::text[]) AND status = 'pending'
         AND request::jsonb->>'model' IN ('claude-code', 'claude-code:auto')
       RETURNING *
     )
     SELECT refused.*, ${NOTIFY_SESSION_AVAILABLE}
     FROM refused`,
    [tenant.id, threadRefs, Date.now(), CLAUDE_CODE_SHARED_CHAT_REASON],
  );
  await client.query(
    `UPDATE runs r SET request = (r.request::jsonb || m.request::jsonb)::text
       FROM unnest($2::text[], $3::text[]) AS m(thread_ref, request)
       WHERE r.tenant_id = $1 AND r.session_id = m.thread_ref AND r.status IN ('pending', 'running')
         AND (r.request::jsonb->>'model' IS NULL OR r.request::jsonb->>'model' NOT IN ('claude-code', 'claude-code:auto'))`,
    [tenant.id, threadRefs, [...requests.values()].map((request) => jsonbStringify(request))],
  );
  return rows.map(rowToRun);
}
