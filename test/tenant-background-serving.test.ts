import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import { personalScope, type Principal } from "../src/types.ts";
import { createPostgresRunStore, type PostgresRuntime } from "../src/runs/postgres-run-store.ts";
import { createPostgresDeliveryStore } from "../src/delivery/postgres-delivery-store.ts";
import { createPostgresMapFactory, type PostgresArtifactMaps } from "../src/persistence/durable-map.ts";
import { createPostgresProcessRegistry } from "../src/processes/process-registry.ts";
import { createPostgresFileUploadStore } from "../src/files/file-upload-store.ts";
import { createPostgresVectorStore } from "../src/memory/postgres-vector-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { createTenantSlackRuntimes } from "../src/surfaces/slack-tenants.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";
import type { DeliveryStore } from "../src/delivery/delivery-store.ts";
import { withTenant } from "../src/tenants/context.ts";
import { testDatabaseUrl, createTestMapTables } from "./support/test-database.ts";
import { ownerUrl } from "./support/test-tenant.ts";

const skip = process.env.DATABASE_URL ? false : "set DATABASE_URL (a Postgres) to run the serving claim tests";
const actor: Principal = { id: "internal:U1", type: "internal" };
const [parked, serving] = [randomUUID(), randomUUID()].sort() as [string, string];
let url: string;
let owner: pg.Pool;
let runtime: PostgresRuntime;
let deliveries: DeliveryStore;
let maps: PostgresArtifactMaps;

function turn(threadRef: string): OrchestratorInput {
  return { actor, conversation: { kind: "dm", threadRef, audience: [actor] }, origin: { kind: "direct" }, text: "hi" };
}

before(async () => {
  if (skip) return;
  url = testDatabaseUrl();
  runtime = createPostgresRunStore(url, { claudeCodeTenant: serving });
  deliveries = createPostgresDeliveryStore(url);
  maps = createPostgresMapFactory(url);
  await createTestMapTables(url, { serving_probe: [] });
  await runtime.runs.list({ limit: 1 });
  await deliveries.pending("slack");
  owner = new pg.Pool({ connectionString: ownerUrl(url).toString() });
  await owner.query(`INSERT INTO tenants(id, settings) VALUES ($1, '{}'), ($2, '{"serving": false}')`, [
    serving,
    parked,
  ]);
});

after(async () => {
  await runtime?.close();
  await maps?.pool.close();
  await owner?.end();
});

test("background claims skip work owned by a tenant that is not serving", { skip }, async () => {
  const probes = maps.map<{ n: number }>("serving_probe");
  const processes = createPostgresProcessRegistry(url);
  const job = { scopeId: "s", sandboxId: "box", kind: "background", command: "c", ttlMs: 1e9 } as const;
  for (const tenant of [serving, parked])
    await withTenant(tenant, async () => {
      await processes.register({ ...job, processId: tenant });
      await runtime.runs.enqueue({ sessionId: `thread:${tenant}`, request: turn(`thread:${tenant}`) });
      await runtime.runs.enqueue({
        sessionId: `cli:${tenant}`,
        request: { ...turn(`cli:${tenant}`), model: "claude-code" },
      });
      await deliveries.enqueue({ destination: { type: "slack", target: tenant }, text: "hi", idempotencyKey: tenant });
      await probes.put(tenant, { n: 1 });
      await maps.map("slack_installation").put(tenant, { teamId: tenant });
    });

  const claimed = (await runtime.runs.claim("worker", 60_000, 10)).map((run) => run.sessionId);
  assert.deepEqual(claimed.sort(), [`cli:${serving}`, `thread:${serving}`]);

  const tenantsWithDeliveries = (await deliveries.undeliveredTenants("slack")).map((row) => row.tenantId);
  assert.ok(tenantsWithDeliveries.includes(serving));
  assert.ok(!tenantsWithDeliveries.includes(parked));
  const due = await deliveries.claimDue("slack", 60_000);
  assert.deepEqual(
    due.map((delivery) => delivery.tenantId),
    [serving],
  );

  const mapTenants = (await probes.claimTenants()).map((row) => row.tenantId);
  assert.ok(mapTenants.includes(serving));
  assert.ok(!mapTenants.includes(parked));
  await owner.query("UPDATE process_sessions SET bot_actor = 'bot'");
  const botJobTenants = (await processes.claimLiveBotJobs()).map((row) => row.tenantId);
  assert.deepEqual(botJobTenants, [serving]);
  const tenantsOf = (rows: { tenantId: string }[]) => rows.map((row) => row.tenantId);
  assert.deepEqual(tenantsOf(await processes.claimExpired(Date.now() + 2e9)), [serving]);

  const uploads = createPostgresFileUploadStore(url);
  const vectors = createPostgresVectorStore(url);
  const signals = createPostgresRunSignalStore(url);
  await Promise.all([uploads.claimExpired(0), vectors.claimTenants(), signals.pendingRuns()]);
  const both = "FROM tenants WHERE id IN ($1, $2)";
  await owner.query(
    `INSERT INTO file_uploads(tenant_id, id, actor_id, state, size_bytes, expires_at, data) SELECT id, id, 'a', 'pending', 1, 0, '{}' ${both}`,
    [serving, parked],
  );
  await owner.query(
    `INSERT INTO memory_facts(tenant_id, scope_id, text, sensitivity, source_unknown, created_at, updated_at) SELECT id, 's', 'f', 'internal', false, 0, 0 ${both}`,
    [serving, parked],
  );
  await owner.query(`INSERT INTO run_signals(tenant_id, run_id, kind, created_at) SELECT id, id, 'steer', 0 ${both}`, [
    serving,
    parked,
  ]);
  assert.deepEqual(tenantsOf(await uploads.claimExpired(Date.now())), [serving]);
  assert.deepEqual(tenantsOf(await vectors.claimTenants()), [serving]);
  assert.deepEqual(tenantsOf(await signals.pendingRuns()), [serving]);

  const discovered: string[] = [];
  const sessions = createPostgresSessionStore(url);
  const discovery = createTenantSlackRuntimes({
    runtimeFor: (tenant) => {
      discovered.push(tenant);
      return { start: () => undefined, reconcile: async () => undefined, stop: async () => undefined };
    },
    tenants: () => sessions.tenantLookup.slackTenants(),
    onError: (error) => assert.ifError(error),
  });
  discovery.start();
  await discovery.stop();
  assert.deepEqual(discovered, [serving]);
});

test("the reaper leaves an expired lease of a tenant that is not serving alone", { skip }, async () => {
  await owner.query(`UPDATE runs SET status = 'running', lease_token = 'stale', lease_expires_at = 1`);
  const reaped: string[] = [];
  await runtime.runs.reapExpired({ onReap: (event) => void reaped.push(event.sessionId) });
  assert.ok(reaped.includes(`thread:${serving}`));
  assert.ok(!reaped.includes(`thread:${parked}`));
});

test("the Hidden Chat reaper removes parked discarded runs past retention", { skip }, async () => {
  const sessions = createPostgresSessionStore(url);
  for (const tenantId of [serving, parked]) {
    const ref = `discarded:${tenantId}`;
    await withTenant(tenantId, async (tenant) => {
      await runtime.runs.enqueue({ sessionId: ref, request: { ...turn(ref), ephemeral: true } });
      await sessions.recordEphemeralDiscardAndAbort(tenant, ref);
    });
  }
  assert.equal(await sessions.reapDiscardedEphemeralRuns(0, 10), 1);
  const repaired = await owner.query(
    "SELECT tenant_id::text AS tenant_id FROM runs WHERE session_id LIKE 'discarded:%'",
  );
  assert.deepEqual(repaired.rows, [{ tenant_id: parked }]);
  const parkedRef = `discarded:${parked}`;
  const expiredRef = `discarded:expired:${parked}`;
  const leasedRef = `discarded:leased:${parked}`;
  await withTenant(parked, async (tenant) => {
    for (const ref of [expiredRef, leasedRef]) {
      await runtime.runs.enqueue({ sessionId: ref, request: { ...turn(ref), ephemeral: true } });
      await sessions.recordEphemeralDiscardAndAbort(tenant, ref);
    }
    assert.equal(await sessions.getByThread(parkedRef), null);
  });
  await owner.query(
    "UPDATE runs SET status = 'running', lease_token = 'lease', lease_expires_at = CASE WHEN session_id = $1 THEN 1 ELSE $3::bigint END WHERE session_id IN ($1, $2)",
    [expiredRef, leasedRef, Date.now() + 60_000],
  );
  await owner.query("UPDATE ephemeral_chat_discards SET discarded_at = 1 WHERE tenant_id = $1", [parked]);
  assert.equal(await sessions.reapDiscardedEphemeralRuns(2, 10), 2);
  const remaining = await owner.query("SELECT session_id FROM runs WHERE session_id LIKE 'discarded:%'");
  assert.deepEqual(remaining.rows, [{ session_id: leasedRef }]);
  assert.equal(await sessions.reapExpiredEphemeralDiscards(2, 10), 2);
  await withTenant(parked, async (tenant) => {
    assert.equal(await sessions.wasEphemeralDiscarded(tenant, parkedRef), false);
    assert.equal(await sessions.wasEphemeralDiscarded(tenant, expiredRef), false);
    assert.equal(await sessions.wasEphemeralDiscarded(tenant, leasedRef), true);
  });
});

test("expired Hidden Chat admissions are reaped while their tenant is parked", { skip }, async () => {
  const sessions = createPostgresSessionStore(url);
  const expired = `expired-admission:${parked}`;
  const current = `current-admission:${parked}`;
  await owner.query(
    `INSERT INTO ephemeral_chat_admissions (tenant_id, thread_ref, principal_id, expires_at)
       VALUES ($1, $2, 'owner', 1), ($1, $3, 'owner', $4)`,
    [parked, expired, current, Date.now() + 60_000],
  );
  assert.equal(await sessions.reapExpiredEphemeralAdmissions(10), 1);
  await withTenant(parked, async (tenant) => {
    assert.equal(await sessions.hasEphemeralAdmission(tenant, expired, "owner"), false);
    assert.equal(await sessions.hasEphemeralAdmission(tenant, current, "owner"), true);
  });
});

test("discarded Hidden Chat transcripts wait for serving or the retention cutoff", { skip }, async () => {
  const sessions = createPostgresSessionStore(url);
  const parkedRun = await withTenant(parked, async (tenant) => {
    const ref = `hidden:${parked}`;
    const session = await sessions.getOrCreateByThread(
      ref,
      "dm",
      personalScope(actor.id),
      undefined,
      "web",
      { ephemeral: true },
      tenant,
    );
    await sessions.recordEphemeralDiscardAndAbort(tenant, ref);
    return session;
  });
  const servingRun = await withTenant(serving, async (tenant) => {
    const ref = `hidden:${serving}`;
    const session = await sessions.getOrCreateByThread(
      ref,
      "dm",
      personalScope(actor.id),
      undefined,
      "web",
      { ephemeral: true },
      tenant,
    );
    await sessions.recordEphemeralDiscardAndAbort(tenant, ref);
    return session;
  });
  const legacy = await withTenant(parked, (tenant) =>
    sessions.getOrCreateByThread(
      `hidden:legacy:${parked}`,
      "dm",
      personalScope(actor.id),
      undefined,
      "web",
      { ephemeral: true },
      tenant,
    ),
  );
  await owner.query("UPDATE sessions SET created_at = 0, last_activity = 0 WHERE id = $1", [legacy.id]);
  const claimed = await sessions.claimExpiredEphemeral(Date.now() - 24 * 60 * 60_000);
  assert.equal(claimed.filter(({ id }) => id === legacy.id).length, 1);
  assert.ok(claimed.some(({ id }) => id === servingRun.id));
  assert.ok(!claimed.some(({ id }) => id === parkedRun.id));
  await owner.query("UPDATE sessions SET created_at = 1, last_activity = 1 WHERE id = $1", [parkedRun.id]);
  const agedTranscript = await sessions.claimExpiredEphemeral(Date.now() - 24 * 60 * 60_000);
  assert.equal(agedTranscript.filter(({ id }) => id === parkedRun.id).length, 1);
  await owner.query("UPDATE sessions SET created_at = $2, last_activity = $2 WHERE id = $1", [
    parkedRun.id,
    Date.now(),
  ]);
  await owner.query("UPDATE ephemeral_chat_discards SET discarded_at = 1 WHERE thread_ref = $1", [parkedRun.threadRef]);
  const afterRetention = await sessions.claimExpiredEphemeral(Date.now() - 24 * 60 * 60_000);
  assert.equal(afterRetention.filter(({ id }) => id === parkedRun.id).length, 1);
});
