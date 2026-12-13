import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import pg from "pg";
import {
  applyPgMigrations,
  createPgPool,
  definePgMigration,
  migrateDatabase,
  PG_MIGRATIONS_TABLE,
} from "../src/persistence/pg-pool.ts";
import { settle } from "./support/settle.ts";

const databaseUrl = process.env.DATABASE_URL;
const skip = !databaseUrl;

function names(): { id: string; table: string } {
  const suffix = randomUUID().replaceAll("-", "");
  return { id: `test/integration/${suffix}/0001`, table: `migration_test_${suffix}` };
}

test("concurrent index migrations adopt prebuilt indexes and serialize retries", { skip }, async () => {
  const a = new pg.Pool({ connectionString: databaseUrl });
  const b = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const index = `${table}_idx`;
  const migration = definePgMigration({
    id,
    statements: [`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON ${table}(value)`],
  });
  try {
    await a.query(`CREATE TABLE ${table}(value INT NOT NULL)`);
    await a.query(`CREATE INDEX CONCURRENTLY ${index} ON ${table}(value)`);
    const original = await a.query("SELECT to_regclass($1)::oid AS oid", [index]);
    await Promise.all([applyPgMigrations(a, [migration]), applyPgMigrations(b, [migration])]);
    const adopted = await a.query("SELECT to_regclass($1)::oid AS oid", [index]);
    assert.deepEqual(adopted.rows, original.rows);
    const ledger = await a.query(`SELECT checksum FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    assert.deepEqual(ledger.rows, [{ checksum: migration.checksum }]);
  } finally {
    await a.query(`DROP TABLE IF EXISTS ${table}`);
    await a.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await Promise.all([a.end(), b.end()]);
  }
});

test("failed concurrent index builds are unrecorded and rebuild invalid indexes on retry", { skip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const index = `${table}_idx`;
  const migration = definePgMigration({
    id,
    statements: [`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON ${table}(value)`],
  });
  try {
    await pool.query(`CREATE TABLE ${table}(value INT NOT NULL)`);
    await pool.query(`INSERT INTO ${table} VALUES (1), (1)`);
    await assert.rejects(applyPgMigrations(pool, [migration]), /could not create unique index/);
    const failed = await pool.query("SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass($1)", [index]);
    assert.deepEqual(failed.rows, [{ indisvalid: false }]);
    assert.equal((await pool.query(`SELECT 1 FROM ${PG_MIGRATIONS_TABLE} WHERE id=$1`, [id])).rowCount, 0);
    await pool.query(`DELETE FROM ${table}`);
    await pool.query(`INSERT INTO ${table} VALUES (1), (2)`);
    await applyPgMigrations(pool, [migration]);
    const repaired = await pool.query("SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass($1)", [index]);
    assert.deepEqual(repaired.rows, [{ indisvalid: true }]);
    assert.equal((await pool.query(`SELECT 1 FROM ${PG_MIGRATIONS_TABLE} WHERE id=$1`, [id])).rowCount, 1);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await pool.end();
  }
});

test("concurrent index migrations reject mixed transactional statements before execution", { skip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  try {
    await assert.rejects(
      applyPgMigrations(pool, [
        definePgMigration({
          id,
          statements: [
            `CREATE TABLE ${table}(value INT)`,
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${table}_idx ON ${table}(value)`,
          ],
        }),
      ]),
      /must contain only concurrent indexes/,
    );
    assert.equal((await pool.query("SELECT to_regclass($1) AS name", [table])).rows[0].name, null);
  } finally {
    await pool.end();
  }
});

test("concurrent index retry resolves indexes in the target table schema", { skip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const schema = `s_${table}`;
  const index = `${table}_idx`;
  const migration = definePgMigration({
    id,
    statements: [`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON ${schema}.events(value)`],
  });
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`CREATE TABLE ${schema}.events(value INT)`);
    await pool.query(`CREATE TABLE ${table}(value INT)`);
    await pool.query(`CREATE INDEX ${index} ON ${table}(value)`);
    const original = await pool.query("SELECT to_regclass($1)::oid AS oid", [index]);
    await pool.query(`INSERT INTO ${schema}.events VALUES (1), (1)`);
    await assert.rejects(applyPgMigrations(pool, [migration]), /could not create unique index/);
    await pool.query(`DELETE FROM ${schema}.events`);
    await applyPgMigrations(pool, [migration]);
    assert.deepEqual((await pool.query("SELECT to_regclass($1)::oid AS oid", [index])).rows, original.rows);
    const repaired = await pool.query("SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass($1)", [
      `${schema}.${index}`,
    ]);
    assert.deepEqual(repaired.rows, [{ indisvalid: true }]);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id=$1`, [id]);
    await pool.end();
  }
});

test("concurrent migrators apply one version exactly once", { skip }, async () => {
  const a = new pg.Pool({ connectionString: databaseUrl });
  const b = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const migration = definePgMigration({
    id,
    statements: [`CREATE TABLE ${table}(value INT NOT NULL)`, `INSERT INTO ${table}(value) VALUES (1)`],
  });
  try {
    await Promise.all([applyPgMigrations(a, [migration]), applyPgMigrations(b, [migration])]);
    const rows = await a.query(`SELECT value FROM ${table}`);
    assert.deepEqual(rows.rows, [{ value: 1 }]);
    const applied = await a.query(`SELECT checksum FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    assert.equal(applied.rows[0]?.checksum, migration.checksum);
  } finally {
    await a.query(`DROP TABLE IF EXISTS ${table}`);
    await a.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await Promise.all([a.end(), b.end()]);
  }
});

test("an applied migration rejects checksum drift", { skip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  try {
    await applyPgMigrations(pool, [
      definePgMigration({ id, statements: [`CREATE TABLE ${table}(value INT NOT NULL)`] }),
    ]);
    await assert.rejects(
      applyPgMigrations(pool, [definePgMigration({ id, statements: [`CREATE TABLE ${table}(value TEXT NOT NULL)`] })]),
      /checksum mismatch/,
    );
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await pool.end();
  }
});

test("a failed migration rolls back and is not recorded", { skip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  try {
    await assert.rejects(
      applyPgMigrations(pool, [
        definePgMigration({
          id,
          statements: [`CREATE TABLE ${table}(value INT NOT NULL)`, `INSERT INTO missing_${table} VALUES (1)`],
        }),
      ]),
    );
    const tableState = await pool.query("SELECT to_regclass($1) AS name", [table]);
    assert.equal(tableState.rows[0]?.name, null);
    const applied = await pool.query(`SELECT 1 FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    assert.equal(applied.rowCount, 0);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
    await pool.end();
  }
});

for (const lock of ["qm:schema-migrations"]) {
  test(`waiting for the ${lock} lock does not deadlock a concurrent index build`, { skip }, async () => {
    const admin = new pg.Pool({ connectionString: databaseUrl });
    const holder = new pg.Client({ connectionString: databaseUrl });
    const { id, table } = names();
    const store = createPgPool(databaseUrl!);
    await holder.connect();
    try {
      await admin.query(`CREATE TABLE ${table}(value INT NOT NULL)`);
      await admin.query(`INSERT INTO ${table}(value) VALUES (1)`);
      const holderPid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await holder.query("SELECT pg_advisory_lock(hashtext($1))", [lock]);
      const ready = migrateDatabase(databaseUrl!);
      let startFailure: unknown;
      ready.catch((error: unknown) => {
        startFailure = error;
      });
      let waiting = 0;
      await settle(async () => {
        const waiters = await admin.query(
          "SELECT 1 FROM pg_stat_activity WHERE pid NOT IN (pg_backend_pid(), $1) AND query LIKE '%advisory_lock(hashtext(%'",
          [holderPid],
        );
        waiting = waiters.rowCount ?? 0;
        return waiting > 0;
      });
      assert.ok(
        waiting,
        `the store never waited for the schema lock${startFailure ? `: ${String(startFailure)}` : ""}`,
      );
      try {
        await holder.query(`CREATE INDEX CONCURRENTLY ${table}_idx ON ${table}(value)`);
      } finally {
        await holder.query("SELECT pg_advisory_unlock(hashtext($1))", [lock]);
      }
      await ready;
      assert.deepEqual(await store.q(`SELECT value FROM ${table}`), [{ value: 1 }]);
    } finally {
      await holder.end();
      await store.close();
      await admin.query(`DROP TABLE IF EXISTS ${table}`);
      await admin.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [id]);
      await admin.end();
    }
  });
}

test("a migration recorded by an earlier step's SQL in the same run is not applied again", { skip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const { id, table } = names();
  const sibling = definePgMigration({ id: `${id}/b`, statements: [`INSERT INTO ${table}(value) VALUES (2)`] });
  const recorder = definePgMigration({
    id: `${id}/a`,
    statements: [
      `CREATE TABLE ${table}(value INT)`,
      `INSERT INTO ${PG_MIGRATIONS_TABLE}(id, checksum) VALUES ('${sibling.id}', '${sibling.checksum}')`,
    ],
  });
  try {
    await applyPgMigrations(pool, [recorder, sibling]);
    assert.deepEqual((await pool.query(`SELECT value FROM ${table}`)).rows, []);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id LIKE $1`, [`${id}/%`]);
    await pool.end();
  }
});

test(
  "a migration that replaces earlier ones is recorded without running once all of them are applied",
  { skip },
  async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    const { id, table } = names();
    const created = definePgMigration({ id: `${id}/a`, statements: [`CREATE TABLE ${table}(value INT)`] });
    const filled = definePgMigration({ id: `${id}/b`, statements: [`INSERT INTO ${table}(value) VALUES (1)`] });
    const baseline = definePgMigration({
      id: `${id}/baseline`,
      statements: [`CREATE TABLE ${table}(value INT)`],
      replaces: [created.id, filled.id],
    });
    try {
      await applyPgMigrations(pool, [created]);
      await assert.rejects(applyPgMigrations(pool, [baseline]), /missing 1 of them \(.*\/b\)/);
      await applyPgMigrations(pool, [filled, baseline]);
      assert.deepEqual((await pool.query(`SELECT value FROM ${table}`)).rows, [{ value: 1 }]);
      const ledger = await pool.query(`SELECT 1 FROM ${PG_MIGRATIONS_TABLE} WHERE id = $1`, [baseline.id]);
      assert.equal(ledger.rowCount, 1);
    } finally {
      await pool.query(`DROP TABLE IF EXISTS ${table}`);
      await pool.query(`DELETE FROM ${PG_MIGRATIONS_TABLE} WHERE id LIKE $1`, [`${id}/%`]);
      await pool.end();
    }
  },
);

test("legacy run repair preserves literal escapes, irrecoverable rows and completed history", { skip }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "CREATE TEMP TABLE runs (tenant_id text, id text PRIMARY KEY, status text, request text, result text, lease_token text, lease_expires_at bigint, worker_id text, finished_at bigint, returned_at bigint, session_id text DEFAULT 'thread')",
    );
    const recoverable = JSON.stringify({ text: "before\u0000after", literal: String.raw`\u0000` });
    const literal = JSON.stringify({ text: String.raw`\u0000` });
    const irrecoverable = String.raw`{"text":"\ud800\u0000"}`;
    await client.query(
      "INSERT INTO runs (tenant_id, id, status, request) SELECT 'tenant', * FROM unnest($1::text[], $2::text[], $3::text[])",
      [
        ["recoverable", "literal", "irrecoverable", "history", "malformed"],
        ["pending", "running", "running", "done", "pending"],
        [recoverable, literal, irrecoverable, recoverable, "{"],
      ],
    );
    const migration = await readFile(
      new URL("../db/migrations/0050-normalize-legacy-live-run-requests.sql", import.meta.url),
      "utf8",
    );
    const repair = migration.replaceAll("public.runs", "pg_temp.runs");
    assert.equal((await client.query(repair)).rowCount, 1);
    assert.equal((await client.query(repair)).rowCount, 0);
    const { rows } = await client.query("SELECT id, request FROM runs");
    assert.deepEqual(Object.fromEntries(rows.map(({ id, request }) => [id, request])), {
      recoverable: JSON.stringify({ text: "beforeafter", literal: String.raw`\u0000` }),
      literal,
      irrecoverable,
      history: recoverable,
      malformed: "{",
    });
    const retire = await readFile(
      new URL("../db/migrations/0052-retire-unusable-legacy-run-requests.sql", import.meta.url),
      "utf8",
    );
    await client.query(
      "UPDATE runs SET worker_id='worker', lease_token='lease', lease_expires_at=10 WHERE id='irrecoverable'",
    );
    assert.equal((await client.query(retire.replaceAll("public.runs", "pg_temp.runs"))).rowCount, 1);
    assert.equal((await client.query(retire.replaceAll("public.runs", "pg_temp.runs"))).rowCount, 0);
    const {
      rows: [failed],
    } = await client.query("SELECT * FROM runs WHERE id='irrecoverable'");
    assert.equal(failed.status, "failed");
    assert.equal(failed.request, irrecoverable);
    assert.equal(failed.worker_id, null);
    assert.equal(failed.lease_token, null);
    assert.equal(failed.lease_expires_at, null);
    assert.ok(failed.finished_at);
    assert.equal(failed.finished_at, failed.returned_at);
    const isolate = await readFile(
      new URL("../db/migrations/0053-isolate-unreadable-run-payloads.sql", import.meta.url),
      "utf8",
    );
    await client.query(isolate.replaceAll("public.runs", "pg_temp.runs"));
    await client.query(isolate.replaceAll("public.runs", "pg_temp.runs"));
    const { rows: archived } = await client.query(
      "SELECT id, status, unreadable_request, request::jsonb AS request FROM runs WHERE unreadable_request IS NOT NULL ORDER BY id",
    );
    const placeholder = {
      actor: { id: "" },
      origin: { kind: "automation" },
      conversation: { kind: "dm", threadRef: "thread", audience: [] },
      text: "",
    };
    assert.deepEqual(archived, [
      { id: "irrecoverable", status: "failed", unreadable_request: irrecoverable, request: placeholder },
      { id: "malformed", status: "failed", unreadable_request: "{", request: placeholder },
    ]);
    const remainingActive = await client.query(
      "SELECT id FROM runs WHERE status IN ('pending', 'running') AND NOT pg_input_is_valid(request, 'jsonb')",
    );
    assert.equal(remainingActive.rowCount, 0);
    const history = await client.query("SELECT request, unreadable_request FROM runs WHERE id='history'");
    assert.deepEqual(history.rows, [{ request: recoverable, unreadable_request: null }]);
    const isolateHistory = await readFile(
      new URL("../db/migrations/0054-isolate-unreadable-run-history.sql", import.meta.url),
      "utf8",
    );
    await client.query("UPDATE runs SET result='{}', finished_at=42, returned_at=43 WHERE id='history'");
    assert.equal((await client.query(isolateHistory.replaceAll("public.runs", "pg_temp.runs"))).rowCount, 1);
    assert.equal((await client.query(isolateHistory.replaceAll("public.runs", "pg_temp.runs"))).rowCount, 0);
    const { rows: terminal } = await client.query(
      "SELECT status, result, finished_at, returned_at, request::jsonb AS request, unreadable_request FROM runs WHERE id='history'",
    );
    assert.deepEqual(terminal, [
      {
        status: "done",
        result: "{}",
        finished_at: "42",
        returned_at: "43",
        request: placeholder,
        unreadable_request: recoverable,
      },
    ]);
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
});
