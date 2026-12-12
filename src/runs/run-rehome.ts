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
  const legacy = await client.query(
    `SELECT id, request FROM runs WHERE tenant_id = $1 AND session_id = ANY($2::text[])
     AND status IN ('pending', 'running') AND NOT pg_input_is_valid(request, 'jsonb')
     FOR UPDATE`,
    [tenant.id, threadRefs],
  );
  if (legacy.rows.length) {
    await client.query(
      `UPDATE runs SET request = normalized.request
       FROM unnest($2::text[], $3::text[]) AS normalized(id, request)
       WHERE runs.tenant_id = $1 AND runs.id = normalized.id`,
      [
        tenant.id,
        legacy.rows.map((row) => row.id),
        legacy.rows.map((row) => jsonbStringify(JSON.parse(row.request as string))),
      ],
    );
  }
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
           (request::jsonb->>'model' = 'claude-code:auto' AND request::jsonb->'approval' IS NOT NULL))
       RETURNING *
     )
     SELECT refused.*, pg_notify('qm_run_available', to_json(encode(sha256(convert_to(session_id, 'UTF8')), 'hex'))::text)
     FROM refused`,
    [tenant.id, threadRefs, Date.now()],
  );
  await client.query(
    `WITH targets AS (
           SELECT r.id, r.request::jsonb AS prior, m.request::jsonb AS patch,
             r.status = 'pending' AND r.request::jsonb->>'model' = 'claude-code:auto'
               AND r.request::jsonb->'approval' IS NULL AND NOT qm_run_saved_chat_input(r)
               AND m.request::jsonb#>>'{conversation,kind}' = 'group' AS use_fallback
           FROM runs r JOIN unnest($2::text[], $3::text[]) AS m(thread_ref, request) ON r.session_id = m.thread_ref
           WHERE r.tenant_id = $1 AND r.status IN ('pending', 'running')
             AND r.request::jsonb->>'model' IS DISTINCT FROM 'claude-code'
             AND NOT (r.status = 'pending' AND COALESCE(r.request::jsonb->>'model' = 'claude-code:auto', false)
               AND qm_run_saved_chat_input(r))
           FOR UPDATE OF r
         )
         UPDATE runs r SET request = (
           CASE WHEN targets.use_fallback
             THEN ((targets.prior - 'model') || targets.patch)
               || CASE WHEN targets.prior->>'claudeCodeFallbackModel' IS NULL
                       THEN jsonb_build_object('claudeCodeFallbackModel', NULL::text)
                       ELSE jsonb_build_object('model', targets.prior->>'claudeCodeFallbackModel') END
             ELSE targets.prior || targets.patch
           END
         )::text,
         execution_class = CASE WHEN targets.use_fallback THEN 'regular' ELSE r.execution_class END
         FROM targets WHERE r.tenant_id = $1 AND r.id = targets.id`,
    [tenant.id, threadRefs, [...requests.values()].map((request) => jsonbStringify(request))],
  );
  return rows.map(rowToRun);
}
