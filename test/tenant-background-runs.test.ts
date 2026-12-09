import assert from "node:assert/strict";
import { testTenant } from "./support/test-tenant.ts";
import { after, before, it } from "node:test";
import type { Orchestrator, OrchestratorInput } from "../src/core/orchestrator.ts";
import { createPostgresRunStore, type PostgresRuntime } from "../src/runs/postgres-run-store.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";
import type { RunSignalStore } from "../src/runs/run-signal-store.ts";
import type { Run } from "../src/runs/run-store.ts";
import { createReaper } from "../src/runs/reaper.ts";
import { createRunPreemption, createWorker } from "../src/runs/worker.ts";
import { boundTenant, currentTenant, withTenant } from "../src/tenants/context.ts";
import type { LeaderLease } from "../src/persistence/leader-lease.ts";
import { personalScope, type Principal } from "../src/types.ts";
import { describeTwoTenants } from "./support/two-tenants.ts";

const actor: Principal = { id: "internal:U1", type: "internal" };
const turn = (text: string): OrchestratorInput => ({
  actor,
  conversation: { kind: "dm", threadRef: "shared-thread", audience: [actor] },
  origin: { kind: "direct" },
  text,
});
const leaderLease: LeaderLease = { hold: async (_key, fn) => fn(new Promise<never>(() => {})) };

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("condition never held");
}

describeTwoTenants("runs claim then bind, as the app login", (db) => {
  let store: PostgresRuntime;
  let signals: RunSignalStore;
  let A = "";
  let B = "";

  before(async () => {
    [A, B] = db.tenants;
    store = createPostgresRunStore(db.appDatabaseUrl, { claudeCodeTenant: A });
    signals = createPostgresRunSignalStore(db.appDatabaseUrl);
  });

  after(async () => {
    await signals?.close?.();
    await store?.close();
  });

  const tenantRuns = async (sessionId: string) =>
    db.owner.q("SELECT tenant_id::text AS tenant, status FROM runs WHERE session_id = $1 ORDER BY tenant_id", [
      sessionId,
    ]);

  it("workers skip expired Claude Code work before the reaper settles it", async () => {
    const [overloads] = await db.owner.q(`SELECT
      to_regprocedure('public.claim_runs(bigint,text,bigint,integer,uuid)') IS NULL
      AND to_regprocedure('public.claim_waiting_runs(bigint,bigint,uuid)') IS NULL
      AND to_regprocedure('public.claim_available_runs(bigint,uuid)') IS NULL AS retired`);
    assert.equal(overloads?.retired, true);
    const maxAgeMs = 60_000.5;
    const claimant = createPostgresRunStore(db.appDatabaseUrl, {
      claudeCodeTenant: A,
      claudeCodeMaxAgeMs: maxAgeMs,
    });
    try {
      const [expired, regular, fresh] = await withTenant(A, async () =>
        Promise.all([
          claimant.runs.enqueue({ sessionId: "expired-cli", request: { ...turn(A), model: "claude-code" } }),
          claimant.runs.enqueue({ sessionId: "old-regular", request: turn(A) }),
          claimant.runs.enqueue({ sessionId: "fresh-cli", request: { ...turn(A), model: "claude-code" } }),
        ]),
      );
      await db.owner.q("UPDATE runs SET created_at = $1 WHERE id = ANY($2::text[])", [
        Math.floor(Date.now() - maxAgeMs - 1_000),
        [expired.run.id, regular.run.id],
      ]);
      assert.equal(await withTenant(A, () => claimant.runs.claimById(expired.run.id, "targeted", 60_000)), null);
      const claimed = await claimant.runs.claim("batch", 60_000, 5);
      assert.deepEqual(new Set(claimed.map(({ id }) => id)), new Set([regular.run.id, fresh.run.id]));
      await withTenant(A, async () => {
        assert.equal((await claimant.runs.get(expired.run.id))?.status, "pending");
        for (const run of claimed) await claimant.runs.complete(run.id, run.leaseToken!, { status: "silent" });
      });
      const now = Date.now();
      assert.equal(await claimant.runs.personWaiting(now), false);
      assert.deepEqual(await withTenant(A, () => claimant.runs.personWaitingIn(["expired-cli"], now)), new Set());
      assert.deepEqual(
        await db.owner.q("SELECT * FROM claim_available_runs($1,$2,$3)", [now, A, Math.floor(now - maxAgeMs)]),
        [],
      );
      await claimant.runs.reapExpired({ maxAgeMs });
      await withTenant(A, async () => {
        assert.equal((await claimant.runs.get(expired.run.id))?.result?.refusalKind, "claude_code_expired");
      });
    } finally {
      await claimant.close();
    }
  });

  it("one worker claims both tenants' runs in the same session id and runs each under its own tenant", async () => {
    await withTenant(A, () => store.runs.enqueue({ sessionId: "w", request: turn(A), maxAttempts: 1 }));
    await withTenant(B, () => store.runs.enqueue({ sessionId: "w", request: turn(B), maxAttempts: 1 }));
    await assert.rejects(store.runs.list(), /No tenant is bound/);
    const ran: Array<[string, string | undefined, number]> = [];
    const orchestrator = {
      async handleTurn(input: OrchestratorInput) {
        const seen = await db.app.q("SELECT count(*)::int AS n FROM runs WHERE session_id = 'w'");
        ran.push([input.text, boundTenant(), Number(seen[0]!.n)]);
        return { status: "silent" };
      },
      screenSecuritySteer: async () => "allow",
      regenerateTitle: async () => null,
    } as unknown as Orchestrator;
    const worker = createWorker({ runs: store.runs, orchestrator, leaseTtlMs: 5_000, pollMs: 5, slots: 2 });
    worker.start();
    await until(() => ran.length === 2);
    await worker.stop(5_000);
    assert.deepEqual(
      ran.sort(),
      [
        [A, A, 1],
        [B, B, 1],
      ].sort(),
    );
    assert.deepEqual(
      await tenantRuns("w"),
      [A, B].sort().map((tenant) => ({ tenant, status: "done" })),
    );
  });

  it("legacy workers skip regular turns targeting pinned Claude Code chats", async () => {
    const thread = "pinned-cli-chat";
    const now = Date.now();
    const queued = await withTenant(A, async (tenant) => {
      await db.owner.forTenant(tenant).q(
        `INSERT INTO sessions(id, tenant_id, type, scope_id, thread_ref, created_at, surface, claude_code_chat)
         VALUES ($1, $2, 'dm', $3, $4, $5, 'web', true)`,
        ["pinned-cli-session", tenant.id, personalScope(actor.id), thread, now],
      );
      return store.runs.enqueue({ sessionId: thread, request: turn("raised by an older API") });
    });
    try {
      assert.deepEqual(await db.owner.q("SELECT * FROM claim_available_runs($1)", [now + 1_000]), []);
      assert.deepEqual(await db.owner.q("SELECT * FROM claim_waiting_runs($1,$2)", [now + 1_000, now + 1_000]), []);
      assert.deepEqual(
        await db.owner.q("SELECT * FROM claim_runs($1,$2,$3,1)", [now + 60_000, "old-worker", now + 1_000]),
        [],
      );
      const [claimed] = await store.runs.claim("new-worker", 60_000, 1);
      assert.equal(claimed?.id, queued.run.id);
      assert.ok(claimed?.leaseToken);
      await withTenant(A, () =>
        store.runs.complete(claimed.id, claimed.leaseToken!, { status: "refused", reason: "pinned route" }),
      );
    } finally {
      await db.owner.q("DELETE FROM sessions WHERE tenant_id = $1 AND thread_ref = $2", [A, thread]);
    }
  });

  it("claims one Claude Code turn per tenant without blocking another tenant", async () => {
    for (const tenant of [A, B]) {
      for (const sessionId of ["cli-first", "cli-second"]) {
        await withTenant(tenant, () =>
          store.runs.enqueue({ sessionId, request: { ...turn(tenant), model: "claude-code" } }),
        );
      }
    }
    assert.deepEqual(await db.owner.q("SELECT * FROM claim_available_runs($1)", [Date.now()]), []);
    const [available] = await db.owner.q("SELECT * FROM claim_available_runs($1,$2,0)", [Date.now(), A]);
    assert.equal(available?.tenant_id, A);
    const [first, second] = await withTenant(A, (tenant) =>
      db.owner.forTenant(tenant).transaction(async (client) => {
        const now = Date.now();
        const { rows } = await client.query<{ tenant_id: string; id: string }>(
          "SELECT * FROM claim_runs($1,$2,$3,1,$4,0)",
          [now + 60_000, "cli-first-worker", now, A],
        );
        assert.equal(rows.length, 1);
        const [other] = await db.owner.q("SELECT * FROM claim_runs($1,$2,$3,1,$4,0)", [
          now + 60_000,
          "cli-second-worker",
          now,
          B,
        ]);
        assert.ok(other);
        assert.notEqual(other.tenant_id, rows[0]!.tenant_id);
        return [rows[0]!, { tenant_id: String(other.tenant_id), id: String(other.id) }] as const;
      }),
    );
    assert.equal(await store.runs.personWaiting(Date.now()), false);
    assert.deepEqual(await db.owner.q("SELECT * FROM claim_available_runs($1,$2,0)", [Date.now(), A]), []);
    const decline = await withTenant(A, async () =>
      store.runs.enqueue({
        sessionId: "cli-decline",
        request: { ...turn(A), model: "claude-code", approval: { requestId: "held", approved: false } },
      }),
    );
    assert.equal(await store.runs.personWaiting(Date.now()), true);
    const [declined] = await store.runs.claim("cli-decline-worker", 60_000, 2);
    assert.ok(declined?.leaseToken);
    assert.equal(declined.id, decline.run.id);
    await withTenant(A, () => store.runs.complete(declined.id, declined.leaseToken!, { status: "silent" }));

    for (const claim of [first, second]) {
      await withTenant(claim.tenant_id, async () => {
        const run = await store.runs.get(claim.id);
        assert.ok(run?.leaseToken);
        await store.runs.complete(run.id, run.leaseToken, { status: "silent" });
      });
    }

    const withoutProfile = await db.owner.q("SELECT * FROM claim_runs($1,$2,$3,1)", [
      Date.now() + 60_000,
      "regular-only-worker",
      Date.now(),
    ]);
    assert.deepEqual(withoutProfile, []);
    const [remaining] = await store.runs.claim("cli-slots", 60_000, 4);
    assert.equal(remaining?.tenantId, A);
    const [remainingB] = await db.owner.q("SELECT * FROM claim_runs($1,$2,$3,1,$4,0)", [
      Date.now() + 60_000,
      "cli-b",
      Date.now(),
      B,
    ]);
    assert.equal(remainingB?.tenant_id, B);
    for (const [tenantId, id] of [
      [A, remaining!.id],
      [B, String(remainingB!.id)],
    ] as const) {
      await withTenant(tenantId, async () => {
        const run = await store.runs.get(id);
        assert.ok(run?.leaseToken);
        await store.runs.complete(id, run.leaseToken, { status: "silent" });
      });
    }
  });

  it("does not lock a regular run outside the selected Claude Code claim batch", async () => {
    const [cli, regular] = await withTenant(A, async () => [
      (await store.runs.enqueue({ sessionId: "one-slot-cli", request: { ...turn("cli"), model: "claude-code" } })).run,
      (await store.runs.enqueue({ sessionId: "one-slot-regular", request: turn("regular") })).run,
    ]);
    await withTenant(A, (tenant) =>
      db.owner.forTenant(tenant).transaction(async (client) => {
        const now = Date.now();
        const first = await client.query("SELECT * FROM claim_runs($1,$2,$3,1,$4,0)", [
          now + 60_000,
          "one-slot",
          now,
          A,
        ]);
        assert.equal(first.rows[0]?.id, cli.id);
        const second = await db.owner.q("SELECT * FROM claim_runs($1,$2,$3,1)", [now + 60_000, "second-slot", now]);
        assert.equal(second[0]?.id, regular.id);
      }),
    );
    await withTenant(A, async () => {
      for (const { id } of [cli, regular]) {
        const claimed = await store.runs.get(id);
        assert.ok(claimed?.leaseToken);
        await store.runs.complete(id, claimed.leaseToken, { status: "silent" });
      }
    });
  });

  it("fills a regular claim when another worker holds the oldest regular row", async () => {
    const [firstRun, secondRun] = await withTenant(A, async () => [
      (await store.runs.enqueue({ sessionId: "regular-first", request: turn("first") })).run,
      (await store.runs.enqueue({ sessionId: "regular-second", request: turn("second") })).run,
    ]);
    await withTenant(A, (tenant) =>
      db.owner.forTenant(tenant).transaction(async (client) => {
        const now = Date.now();
        const first = await client.query("SELECT * FROM claim_runs($1,$2,$3,1)", [now + 60_000, "first", now]);
        assert.equal(first.rows[0]?.id, firstRun.id);
        const second = await db.owner.q("SELECT * FROM claim_runs($1,$2,$3,1)", [now + 60_000, "second", now]);
        assert.equal(second[0]?.id, secondRun.id);
      }),
    );
    await withTenant(A, async () => {
      for (const { id } of [firstRun, secondRun]) {
        const claimed = await store.runs.get(id);
        assert.ok(claimed?.leaseToken);
        await store.runs.complete(id, claimed.leaseToken, { status: "silent" });
      }
    });
  });

  it("refuses global claims from a caller without run update access", async () => {
    const queued = await withTenant(A, () =>
      store.runs.enqueue({ sessionId: "restricted-cli", request: { ...turn("restricted"), model: "claude-code" } }),
    );
    await assert.rejects(
      withTenant(A, (tenant) =>
        db.owner.forTenant(tenant).transaction(async (client) => {
          await client.query("SET LOCAL ROLE pg_read_all_data");
          await client.query("SELECT * FROM claim_runs($1,$2,$3,1,$4,0)", [
            Date.now() + 10_000,
            "reader",
            Date.now(),
            A,
          ]);
        }),
      ),
      { code: "42501" },
    );
    const remaining = await withTenant(A, () => store.runs.get(queued.run.id));
    assert.equal(remaining?.status, "pending");
    assert.equal(remaining?.attempts, 0);
    await withTenant(A, () => store.runs.withdraw(queued.run.id));
  });

  it("settles a queued Claude Code turn after its maximum age and unblocks regular work", async () => {
    const thread = "expired-cli";
    const [cli, regular] = await withTenant(A, async () => [
      (await store.runs.enqueue({ sessionId: thread, request: { ...turn("cli"), model: "claude-code" } })).run,
      (await store.runs.enqueue({ sessionId: thread, request: turn("regular") })).run,
    ]);
    await db.owner.q("UPDATE runs SET created_at = created_at - 1000 WHERE id = $1", [cli.id]);
    assert.deepEqual(
      await db.owner.q("SELECT * FROM claim_runs($1,$2,$3,1)", [Date.now() + 60_000, "without-profile", Date.now()]),
      [],
    );
    await assert.rejects(
      withTenant(B, () => db.app.q("SELECT * FROM expire_unclaimed_claude_code_runs($1,$2)", [Date.now(), Date.now()])),
      { code: "42883" },
    );
    assert.equal((await withTenant(A, () => store.runs.get(cli.id)))?.status, "pending");
    await store.runs.reapExpired({ maxAgeMs: 500 });
    await withTenant(A, async () => {
      const expired = (await store.runs.get(cli.id))?.result;
      assert.match(expired?.reason ?? "", /queued turn expired/);
      assert.equal(expired?.refusalKind, "claude_code_expired");
      const next = await store.runs.claimById(regular.id, "regular-after-expiry", 60_000);
      assert.ok(next?.leaseToken);
      await store.runs.complete(next.id, next.leaseToken, { status: "silent" });
    });
  });

  it("recovers accepted project sends using the original browser nonce", async () => {
    const thread = "project-send-recovery";
    const nonce = "ae50e277-fc4a-4b43-930f-158a9146acaf";
    const token = `send:${nonce}`;
    await withTenant(A, async (tenant) => {
      const { run } = await store.runs.enqueue({
        sessionId: thread,
        request: {
          ...turn("project message"),
          conversation: { ...turn("").conversation, threadRef: thread },
          idempotencyKey: `web:${encodeURIComponent(actor.id)}:${nonce}`,
        },
        dedupKey: `web:${encodeURIComponent(actor.id)}:${nonce}:project-1730000000000`,
      });
      assert.deepEqual(await store.runs.queuedRunRecovery(tenant, thread, [actor.id], [token]), {
        missing: [],
        settled: [],
        drafts: [],
      });
      assert.deepEqual(await store.runs.queuedRunRecovery(tenant, "other-thread", [actor.id], [token]), {
        missing: [token],
        settled: [],
        drafts: [],
      });
      await store.runs.withdraw(run.id);
    });
  });

  it("does not recover an expired prompt with a durable user item and no recorded input sequence", async () => {
    const thread = "expired-after-user-save";
    const saved = await withTenant(A, async () => {
      await db.app.q(
        `INSERT INTO sessions(id, type, scope_id, thread_ref, created_at)
         VALUES ($1, 'dm', $2, $1, 0)`,
        [thread, personalScope(actor.id)],
      );
      const { run } = await store.runs.enqueue({
        sessionId: thread,
        request: { ...turn("saved text"), model: "claude-code" },
      });
      await db.app.q(
        `INSERT INTO items(session_id, turn_id, seq, kind, text, body, created_at)
         VALUES ($1, $2, 0, 'UserMessage', 'saved text', '{}'::jsonb, NOW())`,
        [thread, run.id],
      );
      return run;
    });
    await db.owner.q("UPDATE runs SET created_at = created_at - 1000 WHERE id = $1", [saved.id]);
    await store.runs.reapExpired({ maxAgeMs: 500 });
    await withTenant(A, async (tenant) => {
      const expired = await store.runs.get(saved.id);
      assert.equal(expired?.turnUserSeq, null);
      assert.equal(expired?.result?.refusalKind, undefined);
      assert.match(expired?.result?.reason ?? "", /saved turn expired/);
      assert.deepEqual(await store.runs.queuedRunRecovery(tenant, thread, [actor.id], [saved.id]), {
        missing: [],
        settled: [saved.id],
        drafts: [],
      });
    });
  });

  it("claims a Claude Code decline ahead of all pending turns when the profile is unavailable", async () => {
    const thread = "decline-without-cli";
    const [queued, regular, decline, secondDecline] = await withTenant(A, async () => [
      (await store.runs.enqueue({ sessionId: thread, request: { ...turn("cli"), model: "claude-code:auto" } })).run,
      (await store.runs.enqueue({ sessionId: thread, request: turn("regular") })).run,
      (
        await store.runs.enqueue({
          sessionId: thread,
          request: { ...turn("decline"), model: "claude-code", approval: { approved: false, requestId: "held" } },
        })
      ).run,
      (
        await store.runs.enqueue({
          sessionId: thread,
          request: {
            ...turn("duplicate decline"),
            model: "claude-code",
            approval: { approved: false, requestId: "held" },
          },
        })
      ).run,
    ]);
    await db.owner.q("UPDATE runs SET created_at = created_at - 1000 WHERE id = $1", [queued.id]);
    assert.deepEqual(
      (
        await db.owner.q("SELECT id FROM claim_runs($1,$2,$3,2,NULL::uuid,NULL::bigint)", [
          Date.now() + 60_000,
          "without-profile",
          Date.now(),
        ])
      ).map((row) => row.id),
      [decline.id],
    );
    await withTenant(A, async () => {
      assert.equal((await store.runs.get(queued.id))?.status, "pending");
      const current = await store.runs.get(decline.id);
      assert.ok(current?.leaseToken);
      await store.runs.complete(current.id, current.leaseToken, { status: "silent" });
      await store.runs.withdraw(queued.id);
      await store.runs.withdraw(regular.id);
      await store.runs.withdraw(secondDecline.id);
    });
  });

  it("fences Claude Code dispatch with an unexpired lease", async () => {
    await withTenant(A, async (tenant) => {
      const run = (await store.runs.enqueue({ sessionId: "fenced-cli", request: turn("fenced") })).run;
      const claimed = await store.runs.claimById(run.id, "dispatch-worker", 60_000);
      assert.ok(claimed?.leaseToken);
      let launches = 0;
      const launch = () => {
        launches++;
      };
      assert.equal(await store.runs.withCurrentLease(tenant, run.id, "old-token", launch), false);
      assert.equal(await store.runs.withCurrentLease(tenant, run.id, claimed.leaseToken, launch), true);
      await db.owner.q("UPDATE runs SET lease_expires_at=0 WHERE id=$1", [run.id]);
      assert.equal(await store.runs.withCurrentLease(tenant, run.id, claimed.leaseToken, launch), false);
      assert.equal(launches, 1);
      await store.runs.complete(run.id, claimed.leaseToken, { status: "silent" });
    });
  });

  it("the reaper requeues one tenant's expired lease under that tenant and leaves the other's run alone", async () => {
    const a = await withTenant(A, async () => {
      const { run } = await store.runs.enqueue({ sessionId: "r", request: turn("a"), maxAttempts: 3 });
      return store.runs.claimById(run.id, "dead-worker", 1);
    });
    const b = await withTenant(B, async () => {
      const { run } = await store.runs.enqueue({ sessionId: "r", request: turn("b"), maxAttempts: 3 });
      return store.runs.claimById(run.id, "live-worker", 60_000);
    });
    assert.ok(a && b);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const reaped: Array<[string, string | undefined]> = [];
    const reaper = createReaper(
      {
        ...store.runs,
        reapExpired: (opts) =>
          store.runs.reapExpired({
            ...opts,
            onReap: (event) => {
              reaped.push([event.runId, boundTenant()]);
              opts?.onReap?.(event, testTenant);
            },
          }),
      },
      { intervalMs: 60_000, leaderLease },
    );
    await reaper.sweep();
    assert.deepEqual(reaped, [[a.id, A]]);
    const statuses = Object.fromEntries((await tenantRuns("r")).map((row) => [row.tenant, row.status]));
    assert.deepEqual(statuses, { [A]: "pending", [B]: "running" });
  });

  it("preemption checks each held run for waiting people under that run's own tenant", async () => {
    const held: Array<{ run: Run; shutdown: AbortController; claimedAt: number; parkRequested: boolean }> = [];
    for (const tenant of [A, B])
      held.push(
        await withTenant(tenant, async () => {
          const { run } = await store.runs.enqueue({ sessionId: "p", request: turn(tenant), maxAttempts: 3 });
          await db.owner.q("UPDATE runs SET claim_priority = 2 WHERE id = $1", [run.id]);
          const claimed = await store.runs.claimById(run.id, "w", 60_000);
          assert.ok(claimed);
          return { run: claimed, shutdown: new AbortController(), claimedAt: Date.now(), parkRequested: false };
        }),
      );
    await withTenant(A, () => store.runs.enqueue({ sessionId: "p", request: turn("person"), maxAttempts: 1 }));
    await db.owner.q(
      "UPDATE runs SET created_at = created_at - 60000, claim_priority = 0 WHERE status = 'pending' AND session_id = 'p'",
    );
    const preemption = createRunPreemption({
      runs: store.runs,
      worker: {
        slots: 4,
        held: () => held,
        start() {},
        stopClaims: async () => {},
        drained: async () => {},
        stop: async () => {},
        releaseInFlight: async () => {},
      },
      graceMs: 0,
    });
    assert.equal(await preemption.sweep(), true);
    assert.deepEqual(
      held.map((h) => [h.run.tenantId, h.parkRequested]),
      [
        [A, true],
        [B, false],
      ],
    );
  });

  it("finished runs are claimed across tenants and each is loaded under its own tenant", async () => {
    const finished: string[] = [];
    for (const tenant of [A, B])
      await withTenant(tenant, async () => {
        const { run } = await store.runs.enqueue({ sessionId: "t", request: turn(tenant), maxAttempts: 1 });
        const claimed = await store.runs.claimById(run.id, "w", 60_000);
        await store.runs.complete(run.id, claimed!.leaseToken!, { status: "silent" } as never);
        finished.push(run.id);
      });
    const batch = await store.runs.terminalFinished({ finishedAt: 0, id: "" }, Date.now() + 1_000, 1_000);
    const mine = batch.filter((run) => finished.includes(run.id));
    assert.deepEqual(mine.map((run) => run.tenantId).sort(), [A, B].sort());
    assert.equal(boundTenant(), undefined);
  });

  it("orphaned run signals are listed with each run's tenant and handled under it", async () => {
    await withTenant(A, () => signals.send("orphan", { kind: "steer", text: "a" }));
    await withTenant(B, () => signals.send("orphan", { kind: "steer", text: "b" }));
    const pending = (await signals.pendingRuns()).filter((row) => row.id === "orphan");
    assert.deepEqual(pending.map((row) => row.tenantId).sort(), [A, B].sort());
    for (const { tenantId, id } of pending)
      await withTenant(tenantId, async () => {
        assert.equal(currentTenant(), tenantId);
        assert.deepEqual(
          (await signals.pending(id)).map(({ signal }) => (signal as { text?: string }).text),
          [tenantId === A ? "a" : "b"],
        );
      });
  });
});
