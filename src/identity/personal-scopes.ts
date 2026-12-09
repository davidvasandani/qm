import type { PoolClient } from "pg";

export async function movePersonalScope(client: PoolClient, fromUserId: string, toScope: string): Promise<void> {
  await client.query(
    `CREATE TEMP TABLE IF NOT EXISTS personal_scope_moves(tenant_id uuid, alias text, to_scope text) ON COMMIT DROP`,
  );
  await client.query(`INSERT INTO personal_scope_moves VALUES (qm_bound_tenant(), $1, $2)`, [fromUserId, toScope]);
  await client.query(
    `WITH moved AS (
      DELETE FROM scope_metered_check_spend
      WHERE tenant_id = qm_bound_tenant() AND scope_id = 'personal:' || $1 AND scope_id <> $2
      RETURNING tenant_id, recorded_at, calls, input_tokens, output_tokens, cost_usd
    )
    INSERT INTO scope_metered_check_spend AS spend
      (tenant_id, recorded_at, scope_id, calls, input_tokens, output_tokens, cost_usd)
    SELECT tenant_id, recorded_at, $2, calls, input_tokens, output_tokens, cost_usd FROM moved
    ORDER BY recorded_at
    ON CONFLICT (tenant_id, recorded_at, scope_id) DO UPDATE SET
      calls = spend.calls + EXCLUDED.calls,
      input_tokens = spend.input_tokens + EXCLUDED.input_tokens,
      output_tokens = spend.output_tokens + EXCLUDED.output_tokens,
      cost_usd = spend.cost_usd + EXCLUDED.cost_usd`,
    [fromUserId, toScope],
  );
  await client.query(`SELECT FROM qm_move_exact_personal_scopes()`);
  await client.query(`DELETE FROM personal_scope_moves`);
}
