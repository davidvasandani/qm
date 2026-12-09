import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createPostgresBudgetTracker } from "../src/ratelimit/postgres-budget.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { personalScope } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

let URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL (a Postgres) to run the Postgres budget tests";

beforeEach(() => {
  if (URL) URL = testDatabaseUrl();
});

test(
  "pg budget: spend is shared across trackers (instances), trips at the limit, and expires out of the window",
  { skip },
  async () => {
    const a = createPostgresBudgetTracker(URL!, { limitUsd: 1, windowMs: 60_000 });
    const b = createPostgresBudgetTracker(URL!, { limitUsd: 1, windowMs: 60_000 });

    assert.equal((await a.check(tenant, "U1", 1000)).allowed, true);
    await a.record(tenant, "U1", 0.6, 1000);
    assert.equal((await b.check(tenant, "U1", 1000)).allowed, true, "under the cap is visible from another instance");
    await b.record(tenant, "U1", 0.6, 1000);

    const tripped = await a.check(tenant, "U1", 1000);
    assert.equal(tripped.allowed, false, "the cap holds fleet-wide, not per instance");
    assert.equal(tripped.spentUsd > 1, true);

    assert.equal((await a.check(tenant, "U2", 1000)).allowed, true, "budgets are per-principal");
    assert.equal(
      (await a.check(tenant, "U1", 1000 + 61_000)).allowed,
      true,
      "spend outside the window no longer counts",
    );
  },
);

test("pg budget: caps are opt-in — unconfigured allows, configured refuses", { skip }, async () => {
  const unbounded = createPostgresBudgetTracker(URL!);
  await unbounded.record(tenant, "U1", 9_999, 1000);
  assert.equal(
    (await unbounded.check(tenant, "U1", 1000)).allowed,
    true,
    "no configured cap = unlimited (upgrade safety)",
  );
  const capped = createPostgresBudgetTracker(URL!, { limitUsd: 25 });
  const c = await capped.check(tenant, "U1", 1000);
  assert.equal(c.allowed, false);
  assert.equal(c.spentUsd, 9_999);
});

test("metered check spend and budget roll back together and replay only once", { skip }, async () => {
  const date = Date.UTC(2026, 11, 8);
  const store = createPostgresSessionStore(URL!, { now: () => date });
  const tracker = createPostgresBudgetTracker(URL!, { limitUsd: 0.5, windowMs: 60_000 });
  const principalId = "atomic-metered-budget";
  const scope = personalScope(principalId);
  const range = { from: date, today: date, to: date + 86_400_000 };
  const receipt = { id: "test-atomic", budget: { principalId, windowMs: 60_000 } };
  await assert.rejects(
    store.recordMeteredCheckSpend!(tenant, scope, 100, 10, 0.5, {
      ...receipt,
      budget: { ...receipt.budget, windowMs: NaN },
    }),
    /invalid input syntax/,
  );
  assert.deepEqual(await store.scopeSpend!(tenant, scope, range), { today: 0, month: 0 });
  assert.equal((await tracker.check(tenant, principalId, date)).allowed, true);
  await store.recordMeteredCheckSpend!(tenant, scope, 100, 10, 0.5, receipt);
  await store.recordMeteredCheckSpend!(tenant, scope, 100, 10, 0.5, receipt);
  assert.deepEqual(await store.scopeSpend!(tenant, scope, range), { today: 0.5, month: 0.5 });
  assert.deepEqual(await tracker.check(tenant, principalId, date), { allowed: false, spentUsd: 0.5, limitUsd: 0.5 });
});
