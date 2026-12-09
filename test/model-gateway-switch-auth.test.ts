import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { buildModelRuntime } from "../src/model/model-runtime.ts";
import { getRequiredModel } from "../src/model/pi-models.ts";

test("disabling legacy Claude OAuth filters SDK credentials from explicit overrides and the environment", async (t) => {
  const previous = {
    ENABLE_LEGACY_CLAUDE_OAUTH: process.env.ENABLE_LEGACY_CLAUDE_OAUTH,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_OAUTH_TOKEN: process.env.ANTHROPIC_OAUTH_TOKEN,
  };
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.ENABLE_LEGACY_CLAUDE_OAUTH = "false";
  process.env.ANTHROPIC_API_KEY = "sk-ant-oat-env-test";
  process.env.ANTHROPIC_OAUTH_TOKEN = "sk-ant-oat-oauth-test";
  const runtime = await buildModelRuntime({ openai: "openai-test" });
  assert.equal(await runtime.getAuth("anthropic"), undefined);
  assert.equal(await runtime.getAuth("anthropic", { apiKey: "sk-ant-oat-override-test" }), undefined);
  assert.equal(runtime.hasConfiguredAuth("anthropic"), false);
  assert.equal((await runtime.getAuth("openai"))?.auth.apiKey, "openai-test");
  process.env.ANTHROPIC_API_KEY = "sk-ant-api-metered-test";
  assert.equal((await runtime.getAuth("anthropic"))?.auth.apiKey, "sk-ant-api-metered-test");
  assert.equal(runtime.hasConfiguredAuth("anthropic"), true);
  process.env.ENABLE_LEGACY_CLAUDE_OAUTH = "true";
  const legacy = await buildModelRuntime({});
  assert.equal((await legacy.getAuth("anthropic"))?.auth.apiKey, "sk-ant-oat-oauth-test");
});

test("a gateway-only session can switch models mid-turn across providers", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-switch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const from = getRequiredModel("claude-opus-4-5", false);
  const to = getRequiredModel("gpt-5", false);
  const modelRuntime = await buildModelRuntime(
    {},
    {
      url: "https://gateway.invalid",
      apiKey: "test-gateway-key",
      apiKeyHeader: "x-test-key",
      models: { [from.id]: "routed-from", [to.id]: "routed-to" },
    },
  );
  const { session } = await createAgentSession({
    model: from,
    modelRuntime,
    noTools: "builtin",
    sessionManager: SessionManager.inMemory(),
    cwd: dir,
    agentDir: dir,
  });
  await session.setModel(to);
  assert.equal(session.model?.id, to.id);
});

test("the model runtime reports dispatch only when it starts the provider request", async (t) => {
  const model = getRequiredModel("gpt-5", false);
  const context = { messages: [{ role: "user" as const, content: "test", timestamp: Date.now() }] };
  let dispatched = 0;
  const request = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(JSON.stringify({ error: { message: "intentional test response" } }), { status: 400 }),
  );
  const runtime = await buildModelRuntime({ openai: "test-key" }, undefined, undefined, undefined, () => {
    dispatched++;
  });
  const aborted = runtime.streamSimple(model, context, { signal: AbortSignal.abort() });
  await aborted.result();
  assert.equal(request.mock.callCount(), 0);
  assert.equal(dispatched, 0);

  const sent = runtime.streamSimple(model, context);
  await sent.result();
  assert.equal(request.mock.callCount(), 1);
  assert.equal(dispatched, 1);
});
