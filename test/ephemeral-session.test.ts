import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import pg from "pg";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import { createApp } from "../src/api/app.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import { createPostgresAdvisoryLock } from "../src/persistence/advisory-lock.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { ephemeralDiscardLockKey } from "../src/sessions/session-store.ts";
import { createMemoryBlobTransferStore } from "../src/persistence/blob-transfer.ts";
import { createPostgresRunActivityStore } from "../src/runs/postgres-run-activity-store.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { scopeId } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testCore } from "./support/build-app.ts";

test("ephemeral tools expose read-only memory/files/skills, scratch-only execute, and omit durable tools", () => {
  const tools = createAgentTools({ current: null }, { ephemeral: true, controlTools: true });
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const omitted of [
    "apps",
    "background",
    "subagents",
    "sessions",
    "sandbox",
    "cron",
    "webhook",
    "admin",
    "guidance",
    "goal",
  ]) {
    assert.equal(byName.has(omitted), false, `expected ${omitted} to be omitted`);
  }
  const memSchema = byName.get("memory")?.parameters as {
    properties: { action: { anyOf: Array<{ const: string }> } };
  };
  assert.deepEqual(
    memSchema.properties.action.anyOf.map((v) => v.const),
    ["search", "read"],
  );
  const fileSchema = byName.get("files")?.parameters as {
    properties: { action: { const?: string; anyOf?: Array<{ const: string }> } };
  };
  const fileActions = fileSchema.properties.action.anyOf?.map((v) => v.const) ?? [fileSchema.properties.action.const];
  assert.deepEqual(fileActions, ["read"]);
  const execTool = byName.get("execute");
  assert.ok(execTool);
  const execProps = (execTool.parameters as { properties: Record<string, unknown> }).properties;
  assert.equal("scope" in execProps, false);
  assert.equal("background" in execProps, false);
  assert.equal("sandbox_id" in execProps, false);
});

test("ephemeral sessions stay out of listings/search and hard-delete on clear and TTL", async () => {
  const url = testDatabaseUrl();
  const sessions = createPostgresSessionStore(url);
  const { runs } = createPostgresRunStore(url);
  const runActivity = createPostgresRunActivityStore(url);
  const pool = new pg.Pool({ connectionString: url });
  const lockPool = createPgPool(url);
  const lock = createPostgresAdvisoryLock(lockPool);
  try {
    const user = "alice@example.com";
    const personal = scopeId("personal", user);
    const threadRef = `web:${user}:eph-1`;
    const session = await sessions.getOrCreateByThread(
      threadRef,
      "dm",
      personal,
      undefined,
      "web",
      { ephemeral: true },
      ambientTenant(),
    );
    assert.equal(session.ephemeral, true);
    await sessions.addParticipant(session.id, user);
    await sessions.append(
      { sessionId: session.id },
      { kind: "UserMessage", text: "secret token NEBULA_42", author: user },
    );
    await sessions.append({ sessionId: session.id }, { kind: "AgentMessage", text: "ack NEBULA_42" });

    assert.deepEqual(await sessions.listByParticipant(user), []);
    assert.deepEqual((await sessions.listParticipantPage(user, { limit: 20 })).sessions, []);
    assert.deepEqual(await sessions.searchEntries(user, "NEBULA_42"), []);
    assert.deepEqual(await sessions.scopeSessionSummaries(personal, false, { limit: 20 }), []);

    const enqueued = await runs.enqueue({
      sessionId: threadRef,
      request: {
        surface: "web",
        actor: { id: user, type: "internal" },
        conversation: { kind: "dm", threadRef, audience: [{ id: user, type: "internal" }] },
        origin: { kind: "human" },
        text: "secret token NEBULA_42",
        ephemeral: true,
      },
      maxAttempts: 1,
    });
    const claimed = await runs.claim("w-1", 60_000, 1);
    assert.equal(claimed.length, 1);
    await runActivity.append(claimed[0]!.id, { marker: "text_start", seq: 0, createdAt: Date.now() });
    await runs.complete(claimed[0]!.id, claimed[0]!.leaseToken!, { status: "ok", sessionId: session.id, reply: "ok" });

    const app = createApp({
      sessions,
      runs,
      runActivity,
      advisoryLock: lock,
      orchestrator: { handleTurn: async () => ({ status: "ok", sessionId: session.id, reply: "ok" }) } as never,
      surfaces: new Map(),
      directory: {
        resolve: async () => ({ id: user, type: "internal" }),
        list: async () => [],
        get: async () => null,
      } as never,
      config: {
        getSpendLimitDurable: async () => null,
        getSecurityPostureDurable: async () => "standard",
      } as never,
      blobTransfer: createMemoryBlobTransferStore(),
    } as never);

    await pool.query(
      "INSERT INTO run_signals (run_id, kind, text, created_at, tenant_id) VALUES ($1, 'steer', $2, 0, $3)",
      [enqueued.run.id, "private follow-up", ambientTenant().id],
    );
    const followUp = await runs.enqueue({
      sessionId: threadRef,
      request: { ...enqueued.run.request, text: "temporary follow-up", ephemeral: undefined },
    });
    assert.deepEqual(await app.deleteEphemeralSession(ambientTenant(), threadRef, user), { deleted: true });
    assert.equal(await runs.get(followUp.run.id), null);
    const leftSessions = await pool.query("SELECT count(*)::int AS c FROM sessions WHERE id = $1", [session.id]);
    const leftItems = await pool.query("SELECT count(*)::int AS c FROM items WHERE session_id = $1", [session.id]);
    const leftRuns = await pool.query("SELECT count(*)::int AS c FROM runs WHERE session_id = $1", [threadRef]);
    const leftAct = await pool.query("SELECT count(*)::int AS c FROM run_activity WHERE run_id = $1", [
      enqueued.run.id,
    ]);
    assert.equal(leftSessions.rows[0].c, 0);
    assert.equal(leftItems.rows[0].c, 0);
    assert.equal(leftRuns.rows[0].c, 0);
    assert.equal(leftAct.rows[0].c, 0);
    const leftSignals = await pool.query("SELECT id FROM run_signals WHERE run_id = $1", [enqueued.run.id]);
    assert.equal(leftSignals.rowCount, 0);

    const notStarted = `web:${user}:not-started`;
    assert.deepEqual(await app.deleteEphemeralSession(ambientTenant(), notStarted, user), {
      deleted: false,
      reason: "not_found",
    });
    assert.equal(await sessions.wasEphemeralDiscarded(ambientTenant(), notStarted), false);

    const quotaOwner = "unstarted-quota";
    await pool.query(
      `INSERT INTO ephemeral_chat_admissions(tenant_id, thread_ref, principal_id, expires_at)
       SELECT $1, 'web:unstarted-quota:prior-' || n, $3, $2 FROM generate_series(1, 100) n`,
      [ambientTenant().id, Date.now() + 60_000, quotaOwner],
    );
    assert.equal(
      await sessions.reserveEphemeralAdmission(ambientTenant(), "web:unstarted-quota:over-cap", quotaOwner),
      false,
    );
    const expiringRef = "web:unstarted-quota:prior-2";
    const shortExpiry = Date.now() + 5_000;
    await pool.query("UPDATE ephemeral_chat_admissions SET expires_at = $2 WHERE thread_ref = $1", [
      expiringRef,
      shortExpiry,
    ]);
    assert.equal(await sessions.reserveEphemeralAdmission(ambientTenant(), expiringRef, quotaOwner), true);
    const renewed = await pool.query("SELECT expires_at FROM ephemeral_chat_admissions WHERE thread_ref = $1", [
      expiringRef,
    ]);
    assert.ok(Number(renewed.rows[0]?.expires_at) > shortExpiry);
    assert.deepEqual(await app.deleteEphemeralSession(ambientTenant(), "web:unstarted-quota:prior-1", quotaOwner), {
      deleted: true,
    });
    assert.equal(
      await sessions.reserveEphemeralAdmission(ambientTenant(), "web:unstarted-quota:still-over-cap", quotaOwner),
      false,
    );
    await pool.query("UPDATE ephemeral_chat_admissions SET expires_at = 0 WHERE thread_ref = $1", [
      "web:unstarted-quota:prior-1",
    ]);
    assert.equal(
      await sessions.reserveEphemeralAdmission(ambientTenant(), "web:unstarted-quota:now-available", quotaOwner),
      true,
    );

    await pool.query(
      `INSERT INTO ephemeral_chat_admissions(tenant_id, thread_ref, principal_id, expires_at)
       VALUES ($1, 'web:abandoned:expired', 'abandoned', 0)`,
      [ambientTenant().id],
    );
    await app.purgeExpiredEphemeralSessions(0);
    assert.equal(
      (await pool.query("SELECT 1 FROM ephemeral_chat_admissions WHERE principal_id = 'abandoned'")).rowCount,
      0,
    );

    const terminalAtQuotaRef = "web:unstarted-quota:finished-without-session";
    const terminalAtQuota = await runs.enqueue({
      sessionId: terminalAtQuotaRef,
      request: {
        ...enqueued.run.request,
        actor: { id: quotaOwner, type: "internal" },
        conversation: { ...enqueued.run.request.conversation, threadRef: terminalAtQuotaRef },
      },
    });
    const claimedAtQuota = await runs.claimById(terminalAtQuota.run.id, "quota-terminal", 60_000);
    assert.ok(claimedAtQuota?.leaseToken);
    await runActivity.append(claimedAtQuota.id, { marker: "text_start", seq: 0, createdAt: Date.now() });
    await runs.complete(claimedAtQuota.id, claimedAtQuota.leaseToken, {
      status: "refused",
      reason: "no session created",
    });
    assert.deepEqual(await app.deleteEphemeralSession(ambientTenant(), terminalAtQuotaRef, quotaOwner), {
      deleted: true,
    });
    assert.equal(await runs.get(claimedAtQuota.id), null);
    assert.deepEqual(await runActivity.list(claimedAtQuota.id), []);
    assert.deepEqual(await app.deleteEphemeralSession(ambientTenant(), terminalAtQuotaRef, quotaOwner), {
      deleted: true,
    });
    assert.equal(await sessions.wasEphemeralDiscarded(ambientTenant(), terminalAtQuotaRef), true);

    const pendingAtQuotaRef = "web:unstarted-quota:pending-with-signal";
    const pendingAtQuota = await runs.enqueue({
      sessionId: pendingAtQuotaRef,
      request: {
        ...enqueued.run.request,
        actor: { id: quotaOwner, type: "internal" },
        conversation: { ...enqueued.run.request.conversation, threadRef: pendingAtQuotaRef },
      },
    });
    await pool.query(
      "INSERT INTO run_signals (run_id, kind, text, created_at, tenant_id) VALUES ($1, 'steer', $2, 0, $3)",
      [pendingAtQuota.run.id, "private pending follow-up", ambientTenant().id],
    );
    assert.deepEqual(await app.deleteEphemeralSession(ambientTenant(), pendingAtQuotaRef, quotaOwner), {
      deleted: true,
    });
    assert.equal(await runs.get(pendingAtQuota.run.id), null);
    assert.equal(
      (await pool.query("SELECT id FROM run_signals WHERE run_id = $1", [pendingAtQuota.run.id])).rowCount,
      0,
    );

    const stuckRef = `web:${user}:eph-stuck`;
    const stuck = await sessions.getOrCreateByThread(
      stuckRef,
      "dm",
      personal,
      undefined,
      "web",
      { ephemeral: true },
      ambientTenant(),
    );
    await sessions.addParticipant(stuck.id, user);
    await runs.enqueue({
      sessionId: stuckRef,
      request: {
        surface: "web",
        actor: { id: user, type: "internal" },
        conversation: { kind: "dm", threadRef: stuckRef, audience: [{ id: user, type: "internal" }] },
        origin: { kind: "human" },
        text: "still running",
        ephemeral: true,
      },
      maxAttempts: 1,
    });
    const orphanRef = `web:${user}:discarded-first-message`;
    const orphan = await runs.enqueue({
      sessionId: orphanRef,
      request: {
        ...enqueued.run.request,
        conversation: { ...enqueued.run.request.conversation, threadRef: orphanRef },
        text: "discarded first message",
      },
    });
    await sessions.recordEphemeralDiscardAndAbort(ambientTenant(), orphanRef);
    const live = (await runs.claim("w-orphan", 60_000, 5)).find(({ id }) => id === orphan.run.id);
    assert.ok(live);
    await sessions.recordEphemeralDiscardAndAbort(ambientTenant(), orphanRef);
    const abortSignals = await pool.query("SELECT kind FROM run_signals WHERE run_id = $1", [live.id]);
    assert.deepEqual(abortSignals.rows, [{ kind: "abort" }]);
    assert.equal(await app.purgeExpiredEphemeralSessions(0), 0);
    assert.ok(await runs.get(live.id));
    await runActivity.append(live.id, { marker: "text_start", seq: 0, createdAt: Date.now() });
    await runs.complete(live.id, live.leaseToken!, { status: "refused", reason: "discarded" });
    assert.equal(await sessions.getByThread(orphanRef), null);
    assert.equal(await app.purgeExpiredEphemeralSessions(0), 0);
    assert.equal(await runs.get(live.id), null);
    assert.deepEqual(await runActivity.list(live.id), []);

    await pool.query("UPDATE ephemeral_chat_discards SET discarded_at = 0 WHERE thread_ref = $1", [orphanRef]);
    const cutoff = Date.now();
    await pool.query("SELECT * FROM claim_expired_ephemeral_sessions($1, $2, '')", [cutoff, 100]);
    assert.equal(await sessions.wasEphemeralDiscarded(ambientTenant(), orphanRef), true);
    const discardPrefix = `web:${user}:expired-discard-backlog-`;
    await pool.query(
      `INSERT INTO ephemeral_chat_discards (tenant_id, thread_ref, discarded_at)
       SELECT $1::uuid, $2 || n, 0 FROM generate_series(1, 101) n`,
      [ambientTenant().id, discardPrefix],
    );
    await app.purgeExpiredEphemeralSessions(cutoff);
    const discardBacklog = await pool.query("SELECT 1 FROM ephemeral_chat_discards WHERE starts_with(thread_ref, $1)", [
      discardPrefix,
    ]);
    assert.equal(discardBacklog.rowCount, 0);
    assert.equal(await sessions.wasEphemeralDiscarded(ambientTenant(), orphanRef), false);

    const pendingDiscardRef = `web:${user}:discard-before-withdrawal`;
    const pendingDiscard = await runs.enqueue({
      sessionId: pendingDiscardRef,
      request: {
        ...enqueued.run.request,
        conversation: { ...enqueued.run.request.conversation, threadRef: pendingDiscardRef },
      },
    });
    await sessions.recordEphemeralDiscardAndAbort(ambientTenant(), pendingDiscardRef);
    assert.equal((await runs.get(pendingDiscard.run.id))?.status, "pending");
    assert.equal(await app.purgeExpiredEphemeralSessions(0), 0);
    assert.equal(await runs.get(pendingDiscard.run.id), null);

    const backlogRef = `web:${user}:discarded-run-backlog`;
    await sessions.recordEphemeralDiscardAndAbort(ambientTenant(), backlogRef);
    await pool.query(
      `INSERT INTO runs(id, tenant_id, session_id, status, request, created_at, seq)
       SELECT 'discarded-backlog-' || n, $1::uuid, $2, 'done', $3, $4, n FROM generate_series(1, 101) n`,
      [ambientTenant().id, backlogRef, JSON.stringify(enqueued.run.request), Date.now()],
    );
    assert.equal(await app.purgeExpiredEphemeralSessions(0), 0);
    const remaining = await pool.query("SELECT id FROM runs WHERE session_id = $1", [backlogRef]);
    assert.equal(remaining.rowCount, 0);

    const immediateRef = `web:${user}:discarded-terminal-first-message`;
    const immediate = await runs.enqueue({
      sessionId: immediateRef,
      request: {
        ...enqueued.run.request,
        conversation: { ...enqueued.run.request.conversation, threadRef: immediateRef },
      },
    });
    const terminal = (await runs.claim("w-terminal", 60_000, 5)).find(({ id }) => id === immediate.run.id);
    assert.ok(terminal);
    await runActivity.append(terminal.id, { marker: "text_start", seq: 0, createdAt: Date.now() });
    await runs.complete(terminal.id, terminal.leaseToken!, { status: "refused", reason: "discarded" });
    assert.deepEqual(await app.deleteEphemeralSession(ambientTenant(), immediateRef, user), { deleted: true });
    assert.equal(await runs.get(terminal.id), null);
    assert.deepEqual(await runActivity.list(terminal.id), []);

    const discardedRef = `web:${user}:discarded-after-transcript`;
    const discarded = await sessions.getOrCreateByThread(
      discardedRef,
      "dm",
      personal,
      undefined,
      "web",
      { ephemeral: true },
      ambientTenant(),
    );
    await sessions.recordEphemeralDiscardAndAbort(ambientTenant(), discardedRef);
    await sessions.append({ sessionId: discarded.id }, { kind: "AgentMessage", text: "late output" });
    assert.equal(await app.purgeExpiredEphemeralSessions(0), 1);
    assert.equal(await sessions.get(discarded.id), null);

    const expiredRef = `web:${user}:eph-expired`;
    const expired = await sessions.getOrCreateByThread(
      expiredRef,
      "dm",
      personal,
      undefined,
      "web",
      { ephemeral: true },
      ambientTenant(),
    );
    await sessions.addParticipant(expired.id, user);
    const cutoffWithExpiredSession = Date.now() + 10_000;
    const otherLocker = createPostgresAdvisoryLock(lockPool);
    await otherLocker.withLock(ephemeralDiscardLockKey(ambientTenant().id, expiredRef), async () => {
      assert.equal(await app.purgeExpiredEphemeralSessions(cutoffWithExpiredSession), 0);
      assert.ok(await sessions.get(expired.id));
    });
    assert.equal(await app.purgeExpiredEphemeralSessions(cutoffWithExpiredSession), 1);
    assert.equal(await sessions.get(expired.id), null);
    assert.ok(await sessions.get(stuck.id), "in-flight ephemeral session must not be purged while active");
  } finally {
    await pool.end();
    await lockPool.close();
    await runActivity.close?.();
    await runs.close?.();
  }
});

test("ephemeral capability tokens block control-plane writes", async () => {
  const secret = "test-ephemeral-secret-0123456789";
  const server = createInsecureTestServer(
    {
      authorizesCapabilityScope: async () => true,
      listMemoryFacts: async () => [],
    } as never,
    { ...testCore(), capabilitySecret: secret, runs: { get: async () => null } as never },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const token = await mintCapabilityToken(
      {
        aud: CONTROL_PLANE_AUD,
        actorId: "alice@example.com",
        scopeId: scopeId("personal", "alice@example.com"),
        ephemeral: true,
        exp: Date.now() + 60_000,
      },
      secret,
    );
    const res = await fetch(`${url}/v1/memory/facts`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-agent-capability": token,
      },
      body: JSON.stringify({ facts: [{ text: "should not save" }] }),
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "ephemeral_read_only");
    const projRes = await fetch(`${url}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-capability": token },
      body: JSON.stringify({ name: "should not create" }),
    });
    assert.equal(projRes.status, 403);
    assert.equal(((await projRes.json()) as { error: string }).error, "ephemeral_read_only");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
