import test from "node:test";
import assert from "node:assert/strict";
import { createModelRoutes } from "../src/model/model-route.ts";
import { moveGatewayDefaultsToProvider } from "../src/model/own-provider-defaults.ts";
import { defaultModelForProvider } from "../src/model/pi-models.ts";
import type { ScopedConfigStore } from "../src/resolution/config-store.ts";
import { withTenant } from "../src/tenants/context.ts";
import { TEST_TENANT } from "./support/test-tenant.ts";

const claude = defaultModelForProvider("anthropic")!;
const gpt = defaultModelForProvider("openai")!;
const routes = (own: string[]) =>
  createModelRoutes({
    defaultModelId: claude,
    modelGateway: {
      url: "http://gateway.invalid",
      apiKey: "k",
      apiKeyHeader: "x-api-key",
      models: { [claude]: claude },
    },
    resolveProviderKeys: async () => Object.fromEntries(own.map((p) => [p, `${p}-key`])),
    ownProviders: async () => new Set(own),
  });
const summary = (r: { modelId: string; billing: string }) => [r.modelId, r.billing];

test("a plain model id uses the organization's own key for its provider; other gateway models stay on the gateway", () =>
  withTenant(TEST_TENANT, async () => {
    assert.deepEqual(summary(await routes([]).route(claude)), [claude, "model_gateway"]);
    assert.deepEqual(summary(await routes(["anthropic"]).route(claude)), [claude, "org_key"]);
    assert.deepEqual(summary(await routes(["openai"]).route(claude)), [claude, "model_gateway"]);
    assert.deepEqual(summary(await routes(["openai"]).route(claude, { anthropic: "mine" })), [
      claude,
      "personal_account",
    ]);
  }));

test("saving a key for another provider moves the defaults that ran on the gateway", async () => {
  const store = new Map<string, { modelId: string }>([
    ["fallback", { modelId: claude }],
    ["cron", { modelId: gpt }],
  ]);
  const config = {
    getRuntimeSelectionDurable: async () => store.get("base") ?? null,
    setRuntimeSelection: async (_: string, s: { modelId: string }) => void store.set("base", s),
    getPurposeRuntimeDurable: async (p: string) => store.get(p),
    setPurposeRuntime: async (p: string, s: { modelId: string }) => void store.set(p, s),
  } as unknown as ScopedConfigStore;
  const moved = await withTenant(TEST_TENANT, () =>
    moveGatewayDefaultsToProvider(config, routes(["openai"]), "openai", "org:o"),
  );
  assert.deepEqual(moved, [
    { setting: "base-model", label: "Base model", from: claude, to: gpt },
    { setting: "fallback-runtime", label: "Fallback model", from: claude, to: gpt },
  ]);
  assert.equal(store.get("cron")?.modelId, gpt);
});

test("disabled legacy Claude credentials leave unrelated company routes available", async (t) => {
  const previous = process.env.ENABLE_LEGACY_CLAUDE_OAUTH;
  process.env.ENABLE_LEGACY_CLAUDE_OAUTH = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.ENABLE_LEGACY_CLAUDE_OAUTH;
    else process.env.ENABLE_LEGACY_CLAUDE_OAUTH = previous;
  });
  const routes = createModelRoutes({ apiKey: "sk-ant-oat-test", openaiApiKey: "openai-test" });
  const openai = await routes.route("gpt-6-astra");
  assert.ok(routes.servable(openai));
  assert.deepEqual(openai.keys, { openai: "openai-test" });
  assert.equal(routes.servable(await routes.route("claude-sonnet-5")), undefined);
});

test("provider-specific credential resolution preserves its failure without affecting another provider", async () => {
  const unavailable = new Error("credential store unavailable");
  const models = createModelRoutes({
    resolveProviderKeys: async (provider) => {
      if (provider === "anthropic") throw unavailable;
      return { openai: "openai-test" };
    },
  });
  assert.ok(models.servable(await models.route(gpt)));
  await assert.rejects(models.route(claude), (error: unknown) => error === unavailable);
});

test(
  "an Anthropic alias resolves in parallel with other keys using one credential result",
  { timeout: 5_000 },
  async () => {
    for (const [key, preferDirect, billing] of [
      [null, true, "org_key"],
      [null, false, "model_gateway"],
      ["sk-ant-api-metered", true, "org_key"],
    ] as const) {
      let reads = 0;
      let prepared = false;
      const otherKeysStarted = Promise.withResolvers<void>();
      const aliases: Record<string, string> = key ? { [claude]: claude } : {};
      const models = createModelRoutes({
        modelGateway: {
          url: "http://gateway.invalid",
          apiKey: "k",
          apiKeyHeader: "x-api-key",
          models: aliases,
        },
        async prepareProviderKeys() {
          await Promise.resolve();
          if (key) delete aliases[claude];
          else aliases[claude] = claude;
          prepared = true;
        },
        async resolveAnthropicForRoute() {
          assert.equal(prepared, true);
          reads++;
          await otherKeysStarted.promise;
          return { key, preferDirect };
        },
        async resolveProviderKeys(_provider, anthropic, preparedKeys) {
          otherKeysStarted.resolve();
          await preparedKeys;
          const credential = await anthropic;
          return credential?.key ? { anthropic: credential.key } : {};
        },
        ownProviders: async () => assert.fail("routing reread provider statuses"),
      });
      await withTenant(TEST_TENANT, async () => {
        const route = await models.route(claude);
        assert.equal(route.billing, billing);
        assert.equal(Boolean(models.servable(route)), Boolean(key) || !preferDirect);
        assert.equal(reads, 1);
      });
    }
  },
);
