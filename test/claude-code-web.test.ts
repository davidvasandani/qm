import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, chmod, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { signRequest } from "../src/auth/source-auth.ts";
import { mintPortalIdentity, PORTAL_IDENTITY_HEADER } from "../src/auth/portal-identity.ts";
import type { QueuedRunRecovery } from "../src/runs/run-store.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { TEST_TENANT } from "./support/test-tenant-id.ts";
import { personalScope, scopeId } from "../src/types.ts";
import { orgId } from "../src/config.ts";
import { test } from "node:test";
import {
  claudeCodeHistoryPayload,
  claudeCodeHistoryWindow,
  screenClaudeCodeHistory,
} from "../src/model/claude-code-history.ts";
import { allowsClaudeCode, claudeCodeApprovalDigest } from "../src/model/claude-code-scope.ts";
import { installPrincipalLinks } from "../src/directory/person.ts";
import { sharedChatScope } from "../src/sessions/shared-chat.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { createPostgresAdvisoryLock } from "../src/persistence/advisory-lock.ts";
import { ephemeralDiscardLockKey } from "../src/sessions/session-store.ts";
import { testTenant } from "./support/test-tenant.ts";
import { setTimeout as delay } from "node:timers/promises";
import { createSecurityClassifier, screenChunks } from "../src/core/orchestrator/security-screen.ts";
import type { OrchestratorDeps } from "../src/core/orchestrator/types.ts";
import type { ScreenSecurityInput } from "../src/agent/agent.ts";
import {
  AUTOMATIC_CLAUDE_CODE_MODEL,
  isClaudeCodeModel,
  claudeCodePrompt,
  claudeCodeRevisionPrompt,
  runClaudeCode,
} from "../src/model/claude-code-cli.ts";
import { countTokens } from "../src/util/tokens.ts";
import { resolveModel } from "../src/model/pi-models.ts";
import { webMeConfig } from "../src/api/routes/web-me.ts";
import { createServer } from "../src/api/server.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { buildApp } from "./support/build-app.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { testConfig } from "./support/test-config.ts";

test("the authenticated owner’s browser DM uses Claude Code and refuses without a profile", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qm-claude-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "claude");
  await writeFile(
    bin,
    `#!${process.execPath}
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, readdirSync, existsSync, readFileSync, mkdirSync, rmdirSync } from "node:fs";
assert.equal(process.env.HOME, ${JSON.stringify(home)});
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
const args = process.argv.slice(2);
const guidanceIndex = args.indexOf("--append-system-prompt-file");
assert.deepEqual(readdirSync(process.cwd()), guidanceIndex === -1 ? [] : ["standing-guidance.txt"]);
if (args[0] === "auth") {
  appendFileSync(process.env.HOME + "/auth-checks", "check\\n");
  while (existsSync(process.env.HOME + "/pause-auth")) await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => setTimeout(resolve, 250));
  const loggedIn = !existsSync(process.env.HOME + "/signed-out");
  const authMethod = readFileSync(process.env.HOME + "/auth-method", "utf8");
  console.log(JSON.stringify({ loggedIn, authMethod, apiProvider: "firstParty" }));
  process.exit(loggedIn ? 0 : 1);
}
if (existsSync(process.env.HOME + "/signed-out")) {
  console.log(JSON.stringify({ type: "result", subtype: "error", is_error: true, errors: ["Not logged in"] }));
  process.exit(1);
}
assert.equal(args[args.indexOf("--tools") + 1], "");
assert.equal(args[args.indexOf("--setting-sources") + 1], "");
assert.ok(args.includes("--strict-mcp-config"));
assert.ok(args.includes("--disable-slash-commands"));
assert.ok(args.includes("--no-session-persistence"));
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
const messages = JSON.parse(stdin);
if (existsSync(process.env.HOME + "/expect-broker-stdin")) {
  assert.ok(Buffer.byteLength(stdin) <= 512 * 1024);
  assert.ok(!messages.some(message => message.text === " ".repeat(1_060_000)));
}
const revising = messages.at(-1).text.startsWith("QM's reply check requested a revision.");
const continuing = messages.at(-1).text.startsWith("QM's reply check requested that you continue.");
if (existsSync(process.env.HOME + "/expect-guidance")) {
  assert.ok(guidanceIndex >= 0);
  assert.ok(readFileSync(args[guidanceIndex + 1], "utf8").includes("Answer precisely."));
  assert.ok(!messages.some(message => message.role === "system"));
}
appendFileSync(process.env.HOME + "/message-counts", String(messages.length) + "\\n");
assert.ok(revising || continuing || messages.at(-1).text.startsWith("long follow-up ") || ["hello", "stop", "!security-risk", "!current-pair", "!revision-check", "!scope-spend-screen"].includes(messages.at(-1).text));
if (messages.at(-1).text === "!security-risk") assert.equal(messages.length, 1);
if (messages.at(-1).text === "!revision-check") {
  assert.ok(messages.some(message => message.text === "edited reply"));
  assert.ok(!messages.some(message => message.text === "superseded reply"));
}
if (messages.at(-1).text === "!current-pair") assert.ok(!messages.some(message => message.text === "!history-pair"));
assert.ok(!messages.some(message => message.text === "exclude this historical !security-risk"));
assert.ok(!messages.slice(0, -1).some(message => message.text === "!security-risk"));

const lock = process.env.HOME + "/chat-active";
mkdirSync(lock);
try {
  if (existsSync(process.env.HOME + "/hold-output")) {
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: ["ignore", "inherit", "ignore"] }).unref();
  }
  if (existsSync(process.env.HOME + "/hold-normal-output")) {
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: ["ignore", "inherit", "inherit"] }).unref();
  }
  while (existsSync(process.env.HOME + "/pause-chat")) await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => setTimeout(resolve, 250));
  if (existsSync(process.env.HOME + "/verbose-chat")) {
    for (let i = 0; i < 20; i++) console.log(JSON.stringify({ type: "progress", text: "x".repeat(256 * 1024) }));
  }
  const largeReply = existsSync(process.env.HOME + "/long-reply");
  const result = largeReply ? "x".repeat(201000) : revising ? "revised reply from CLI" : continuing ? "continued reply from CLI" : "reply from CLI";
  console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result}));
} finally {
  rmdirSync(lock);
}
`,
  );
  await chmod(bin, 0o700);
  const authMethod = join(home, "auth-method");
  await writeFile(authMethod, "claude.ai");
  const env = {
    CLAUDE_CODE_BIN: bin,
    CLAUDE_CODE_HOME: home,
    CLAUDE_CODE_OWNER: "alice",
    CLAUDE_CODE_TENANT: TEST_TENANT,
  };
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
  }
  const signingSecret = "claude-code-web-signing-secret-0123456";
  let claimRuns = true;
  let checks = 0;
  let holdMeteredObservation: (() => Promise<void>) | undefined;
  const decisionProviders: string[] = [];
  const config = testConfig({
    anthropicApiKey: undefined,
    signingSecret,
    turnWallClockMs: 3000,
    budgetUsdPerWindow: 1_000,
  });
  let screeningCalls = 0;
  const mockAgent = createMockAgent();
  let subscriptionScreening = false;
  const screenSecurity: NonNullable<typeof mockAgent.screenSecurity> = async (screen) => {
    screeningCalls++;
    if (screen.payload.includes("!metered-budget-retry")) {
      screen.recordModelCall({ model: "test", inputTokens: 10_000_000_000, entryCount: 1 });
      return undefined;
    }
    if (screen.payload.includes("!scope-spend-screen"))
      screen.recordModelCall({ model: "test", inputTokens: 10_000, entryCount: 1 });
    return mockAgent.screenSecurity!(screen);
  };
  const built = buildApp(config, {
    agent: {
      ...mockAgent,
      generateTitle: async () => "Shared conversation summary",
      screenSecurity,
      prepareSecurityScreen: async () => ({ metered: !subscriptionScreening, classify: screenSecurity }),
    },
    canClaimRuns: () => claimRuns,
    decisionBackend: {
      async choose({ model, questions, recordGatewayUsage, invokeGateway, signal }) {
        const classify = async () => {
          decisionProviders.push(model.provider);
          const retry = checks++ === 0;
          if (model.provider === "gw") {
            await holdMeteredObservation?.();
            await recordGatewayUsage?.(1_000, { model: model.model, outputTokens: 2 });
          }
          return Object.fromEntries(
            Object.keys(questions).map((id) => [id, { revise: retry ? 1 : 0, keep: retry ? 0 : 1 }]),
          );
        };
        return model.provider === "gw" && invokeGateway ? invokeGateway(classify, signal) : classify();
      },
    },
  });
  built.runtime.start();
  const server = createServer(built.app, {
    ...built,
    ...browserSessionDeps,
    web: { events: {} as never, me: webMeConfig({}), shell: { release: async () => undefined } as never },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const rawPost = (user: string, body = {}, path = "/api/turn", client?: "desktop") =>
    fetch(`${url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: browserSessionDeps.portalUrl,
        cookie: browserSessionCookie(user),
        ...(client ? { "x-qm-client": client } : {}),
      },
      body: JSON.stringify({ text: "hello", ...body }),
    });
  const reservations = new Set<string>();
  const reserveHidden = async (user: string, threadRef: string) => {
    const response = await rawPost(user, { threadRef }, "/api/ephemeral");
    assert.equal(response.status, 200, await response.clone().text());
    reservations.add(threadRef);
  };
  const post = async (
    user: string,
    body: { ephemeral?: boolean; threadRef?: string } & Record<string, unknown> = {},
    path = "/api/turn",
    client?: "desktop",
  ) => {
    if (path === "/api/turn" && body.ephemeral && body.threadRef && !reservations.has(body.threadRef))
      await reserveHidden(user, body.threadRef);
    return rawPost(user, body.ephemeral ? { ...body, ephemeralReservation: true } : body, path, client);
  };
  assert.equal((await post("bob", { model: "claude-code" })).status, 403);
  assert.equal((await post("alice", { model: "claude-code", scopeId: "channel:shared" })).status, 403);
  const sourcePost = async (path: string, payload: object) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify(payload);
    return fetch(`${url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-timestamp": String(timestamp),
        "x-signature": signRequest(signingSecret, timestamp, `POST\n${path}\n${body}`),
        [PORTAL_IDENTITY_HEADER]: await mintPortalIdentity({ p: "alice", exp: Date.now() + 60_000 }, signingSecret),
      },
      body,
    });
  };
  assert.equal((await sourcePost("/v1/web/turn", { model: "claude-code", text: "hello" })).status, 403);
  const waitFor = async (response: Response, timeoutMs = 20_000) => {
    assert.equal(response.status, 202, await response.clone().text());
    return built.runs.waitFor(((await response.json()) as { runId: string }).runId, timeoutMs);
  };
  const send = (text = "hello") => post("alice", { text }).then(waitFor);
  const status = async (user: string) => {
    const response = await fetch(`${url}/api/user-model-auth/claude-code`, {
      headers: { cookie: browserSessionCookie(user) },
    });
    assert.equal(response.status, 200, await response.clone().text());
    return ((await response.json()) as { claudeCode?: string }).claudeCode;
  };
  const mismatchedRegular = await post("alice", { expectedChatRoute: "regular" });
  assert.equal(mismatchedRegular.status, 409);
  assert.match(await mismatchedRegular.text(), /claude_code_route_changed/);
  const authChecks = join(home, "auth-checks");
  await built.config.setIndividualModelAuth(true);
  const owner = await fetch(`${url}/me`, { headers: { cookie: browserSessionCookie("alice") } });
  const ownerModel = (await owner.json()) as { modelAuthConnected: boolean; claudeCodeChat: boolean };
  assert.equal(ownerModel.modelAuthConnected, false);
  assert.equal(ownerModel.claudeCodeChat, true);
  const chatEntry = async (user: string, client?: "desktop") => {
    const response = await fetch(`${url}/me?chatEntry=1`, {
      headers: { cookie: browserSessionCookie(user), ...(client ? { "x-qm-client": client } : {}) },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await chatEntry("alice"), { canOpenChat: true });
  assert.deepEqual(await chatEntry("bob"), { canOpenChat: false });
  assert.deepEqual(await chatEntry("alice", "desktop"), { canOpenChat: true });
  const native = await fetch(`${url}/me`, {
    headers: { cookie: browserSessionCookie("alice"), "x-qm-client": "desktop" },
  });
  const nativeModel = (await native.json()) as { claudeCodeOwner?: true; claudeCodeChat?: true };
  assert.equal(nativeModel.claudeCodeOwner, undefined);
  assert.equal(nativeModel.claudeCodeChat, undefined);
  assert.equal((await fetch(`${url}/readyz`)).status, 200);
  assert.equal(await status("bob"), undefined);
  const routeFor = async (user: string, threadRef: string) => {
    const response = await fetch(`${url}/api/turn?threadRef=${encodeURIComponent(threadRef)}`, {
      headers: { cookie: browserSessionCookie(user) },
    });
    assert.equal(response.status, 200, await response.clone().text());
    return ((await response.json()) as { model: string | null }).model;
  };
  assert.equal(await routeFor("alice", "web:alice:default"), "claude-code");
  const aliasRoute = await fetch(`${url}/api/turn?threadRef=web:alice:default&scopeId=personal:alice-alias`, {
    headers: { cookie: browserSessionCookie("alice") },
  });
  assert.equal(((await aliasRoute.json()) as { model: string }).model, "claude-code");
  assert.equal(await routeFor("bob", "web:bob:default"), null);
  process.env.CLAUDE_CODE_TENANT = randomUUID();
  assert.equal(await status("alice"), undefined);
  assert.equal((await post("alice", { model: "claude-code" })).status, 403);
  process.env.CLAUDE_CODE_TENANT = TEST_TENANT;
  await assert.rejects(readFile(authChecks), { code: "ENOENT" });
  assert.deepEqual(await Promise.all([status("alice"), status("alice")]), ["ready", "ready"]);
  assert.equal(await readFile(authChecks, "utf8"), "check\n");
  const disconnected = await post("alice", { provider: "openai" }, "/api/user-model-auth/disconnect");
  assert.equal(disconnected.status, 200);
  assert.equal(((await disconnected.json()) as { claudeCode?: string }).claudeCode, undefined);
  const regularStatus = await fetch(`${url}/api/user-model-auth/status`, {
    headers: { cookie: browserSessionCookie("alice") },
  });
  assert.equal(regularStatus.status, 200);
  assert.equal(((await regularStatus.json()) as { claudeCode?: string }).claudeCode, undefined);
  assert.equal(await readFile(authChecks, "utf8"), "check\n");
  await writeFile(authMethod, "api_key");
  assert.equal(await status("alice"), "sign_in_required");
  await writeFile(authMethod, "oauth_token");
  process.env.CLAUDE_CODE_BIN = join(home, "missing-cli");
  assert.equal(await status("alice"), "unavailable");
  process.env.CLAUDE_CODE_BIN = bin;
  assert.equal((await built.modelCredentials.availability()).anthropic, false);
  const welcome = await post("alice", { threadRef: `web:alice:welcome:${randomUUID()}` }).then(waitFor);
  assert.equal(welcome.request.model, AUTOMATIC_CLAUDE_CODE_MODEL);
  assert.equal(welcome.result?.status, "ok");
  const verboseChat = join(home, "verbose-chat");
  await writeFile(verboseChat, "");
  const finished = await send();
  await unlink(verboseChat);
  assert.equal(
    finished.result?.status === "ok" ? finished.result.reply : undefined,
    "reply from CLI",
    JSON.stringify(finished.result),
  );
  assert.ok(finished.result?.sessionId);
  assert.equal((await built.sessions.get(finished.result.sessionId))?.title, "hello");
  const nativeAfterPin = await fetch(`${url}/me`, {
    headers: { cookie: browserSessionCookie("alice"), "x-qm-client": "desktop" },
  });
  assert.equal(((await nativeAfterPin.json()) as { claudeCodeOwner?: boolean }).claudeCodeOwner, true);
  const checksBeforeFollowUp = await readFile(authChecks, "utf8");
  assert.equal((await send()).result?.status, "ok");
  assert.equal((await readFile(authChecks, "utf8")).slice(checksBeforeFollowUp.length), "check\n");

  await writeFile(join(home, "signed-out"), "");
  try {
    const priorScreeningCalls = screeningCalls;
    const changedProfileFailure = await send("profile expired after a successful reply");
    assert.equal(changedProfileFailure.result?.status, "refused");
    assert.match(changedProfileFailure.result.reason ?? "", /Sign in to Claude Code/);
    assert.equal((await send("retry after expiry")).result?.refusalKind, "claude_code_unsent");
    assert.equal(screeningCalls, priorScreeningCalls);
    assert.equal((await readFile(authChecks, "utf8")).slice(checksBeforeFollowUp.length), "check\ncheck\ncheck\n");
  } finally {
    await unlink(join(home, "signed-out"));
  }
  const desktopTranscript = await fetch(`${url}/api/sessions/${finished.result.sessionId}`, {
    headers: { cookie: browserSessionCookie("alice"), "x-qm-client": "desktop" },
  });
  assert.equal(desktopTranscript.status, 200);
  const desktopSession = (await desktopTranscript.json()) as { session: { claudeCodeRoute?: string } };
  assert.equal(desktopSession.session.claudeCodeRoute, "unavailable");
  const incompatible = await post("alice", { surfaceBriefing: { name: "Briefing" } });
  assert.equal(incompatible.status, 400);
  assert.match(await incompatible.text(), /Start a new chat/);
  assert.deepEqual(await built.app.regenerateTitle(finished.result.sessionId, "alice"), { title: "hello" });
  await built.config.setIndividualModelAuth(false);
  await built.modelCredentials.set("anthropic", "test-anthropic-key", "test");
  const direct = await built.app.turn({
    actor: { externalId: "alice" },
    conversation: { kind: "dm", threadRef: "web:alice:default" },
    origin: { kind: "direct" },
    surface: "web",
    text: "hello",
  });
  assert.equal(direct.status, "refused");
  assert.match(direct.reason ?? "", /Start a new chat/);
  await assert.rejects(
    built.app.forkSession(finished.result.sessionId, "alice", {
      sideChat: { entrySeq: finished.result.sourceAssistantEntrySeq!, quote: "reply from CLI", occurrence: 0 },
    }),
    /Start a regular chat before sharing content/,
  );
  const privateFork = await built.app.forkSession(finished.result!.sessionId!, "alice");
  assert.ok(privateFork);
  assert.equal(await routeFor("alice", privateFork.session.threadRef), "claude-code");
  const nativeForkRoute = await fetch(
    `${url}/api/turn?threadRef=${encodeURIComponent(privateFork.session.threadRef)}`,
    { headers: { cookie: browserSessionCookie("alice"), "x-qm-client": "desktop" } },
  );
  assert.equal(nativeForkRoute.status, 200);
  assert.deepEqual(await nativeForkRoute.json(), { model: "claude-code", pinned: true, available: false });
  await assert.rejects(built.sessions.setPersona(privateFork.session.id, "test-persona"), /Start a regular chat/);
  const forkStore = createPgPool(config.databaseUrl!);
  try {
    await forkStore
      .forTenant(testTenant)
      .q("UPDATE sessions SET persona_id = $2 WHERE id = $1", [privateFork.session.id, "test-persona"]);
  } finally {
    await forkStore.close();
  }
  const incompatiblePersona = await post("alice", { threadRef: privateFork.session.threadRef, regularChat: true });
  assert.equal(incompatiblePersona.status, 400);
  assert.match(await incompatiblePersona.text(), /Start a new chat/);
  const incompatibleSnapshot = await fetch(`${url}/api/sessions/${privateFork.session.id}`, {
    headers: { cookie: browserSessionCookie("alice") },
  });
  assert.equal(
    ((await incompatibleSnapshot.json()) as { session: { claudeCodeRoute?: string } }).session.claudeCodeRoute,
    "unavailable",
  );
  const held = await send("!security-risk");
  assert.equal(held.result?.status, "pending_approval");
  const approvalId = held.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(approvalId);
  assert.equal((await sourcePost(`/v1/web/approvals/${approvalId}`, { approved: true })).status, 403);
  await assert.rejects(
    built.sessions.consumeApprovalAndAppend(
      { sessionId: held.result.sessionId! },
      {
        kind: "ElicitationResponse",
        elicitId: approvalId,
        approved: true,
        author: "alice",
        step: 2 ** 31,
      },
    ),
    /out of range/,
  );
  assert.ok(await built.app.getApproval(approvalId, "alice"));
  const wrongApprovalRoute = await built.app.turn({
    actor: { externalId: "alice" },
    conversation: { kind: "dm", threadRef: "web:alice:default" },
    origin: { kind: "human" },
    surface: "web",
    text: "!security-risk",
    approval: { requestId: approvalId, approved: true },
  });
  assert.equal(wrongApprovalRoute.status, "refused");
  assert.match(wrongApprovalRoute.reason ?? "", /original Claude Code chat/);
  assert.ok(await built.app.getApproval(approvalId, "alice"));
  assert.deepEqual(held.result?.pendingApprovals?.[0]?.grantModes, { session: false, always: false });
  await writeFile(join(home, "signed-out"), "");
  try {
    const priorScreeningCalls = screeningCalls;
    const signedOutApproval = await post("alice", { approved: true }, `/api/approvals/${approvalId}`).then(waitFor);
    assert.equal(signedOutApproval.result?.status, "refused");
    assert.equal(screeningCalls, priorScreeningCalls);
    assert.ok(await built.app.getApproval(approvalId, "alice"));
  } finally {
    await unlink(join(home, "signed-out"));
  }
  const keychain = built.keychain;
  assert.ok(keychain);
  const keychainLookup = t.mock.method(keychain, "grantsForScope", async () => {
    throw new Error("Tool credential state is unavailable");
  });
  const approved = await post("alice", { approved: true }, `/api/approvals/${approvalId}`)
    .then(waitFor)
    .finally(() => keychainLookup.mock.restore());
  assert.equal(keychainLookup.mock.callCount(), 0);
  assert.match(approved.result?.status === "ok" ? (approved.result.reply ?? "") : "", /reply from CLI$/);
  claimRuns = false;
  const retried = (await built.runs.enqueue({ sessionId: approved.sessionId, request: approved.request })).run;
  let claimed = await built.runs.claimById(retried.id, "interrupted-approval-worker", 60_000);
  for (let attempt = 0; !claimed && attempt < 100; attempt++) {
    await delay(10);
    claimed = await built.runs.claimById(retried.id, "interrupted-approval-worker", 60_000);
  }
  assert.ok(claimed?.leaseToken);
  assert.ok(approved.result?.sessionId);
  await built.sessions.append(
    { sessionId: approved.result.sessionId, turnId: retried.id, runLeaseToken: claimed.leaseToken },
    {
      kind: "ElicitationResponse",
      elicitId: approvalId,
      approved: true,
      author: "alice",
      body: { command: "security-screen", claudeCodeApprovalDigest: claudeCodeApprovalDigest(approved.request.text) },
    },
  );
  claimRuns = true;
  assert.ok(await built.runs.releaseLease(retried.id, claimed.leaseToken));
  const recovered = await built.runs.waitFor(retried.id, 20_000);
  assert.match(recovered.result?.status === "ok" ? (recovered.result.reply ?? "") : "", /reply from CLI$/);

  claimRuns = false;
  const claimThread = () => `web:alice:${randomUUID()}`;
  await built.modelCredentials.set("anthropic", "test-anthropic-key", "test");
  assert.equal(
    (await post("alice", { threadRef: claimThread(), model: "claude-code", surfaceBriefing: { name: "Briefing" } }))
      .status,
    403,
  );
  const blockedThread = claimThread();
  const queuedDesktop = await post("alice", { threadRef: blockedThread }, "/api/turn", "desktop");
  assert.equal(queuedDesktop.status, 202);
  const desktopId = ((await queuedDesktop.json()) as { runId: string }).runId;
  const running = await built.runs.claimById(desktopId, "cli-slot-test", 60_000);
  assert.ok(running?.leaseToken);
  const blocked = await post("alice", { threadRef: blockedThread });
  assert.equal(blocked.status, 202);
  const blockedId = ((await blocked.json()) as { runId: string }).runId;
  const crossModelSteer = await post(
    "alice",
    {
      kind: "steer",
      threadRef: blockedThread,
      text: "queue on Claude Code",
      queuedRunId: blockedId,
    },
    `/api/runs/${desktopId}/signal`,
  );
  assert.equal(crossModelSteer.status, 409);
  assert.match(await crossModelSteer.text(), /different chat model/);
  assert.equal((await built.runs.get(blockedId))?.status, "pending");
  const ready = await post("alice", { threadRef: claimThread() });
  assert.equal(ready.status, 202);
  const readyId = ((await ready.json()) as { runId: string }).runId;
  const extra = await post("alice", { threadRef: claimThread() });
  assert.equal(extra.status, 202);
  const metered = await post("alice", { threadRef: claimThread() }, "/api/turn", "desktop");
  assert.equal(metered.status, 202);
  const claims = await built.runs.claim("cli-slot-test", 10_000, 3);
  assert.equal(claims.length, 2);
  assert.equal(claims.find((run) => isClaudeCodeModel(run.request.model))?.id, readyId);
  assert.ok(!claims.some((run) => run.id === blockedId));
  assert.equal(await built.runs.personWaiting(Date.now()), false, "slot-blocked runs cannot preempt other work");
  const pendingSession = (await built.runs.get(blockedId))!.sessionId;
  assert.deepEqual(await built.runs.personWaitingIn([pendingSession], Date.now()), new Set());
  for (const run of [...claims, running]) await built.runs.complete(run.id, run.leaseToken!, { status: "silent" });
  claimRuns = true;
  const newThread = `web:alice:${randomUUID()}`;
  const simultaneous = await Promise.all([send(), post("alice", { threadRef: newThread }).then(waitFor)]);
  assert.ok(simultaneous.every((run) => run.result?.status === "ok" && run.result.reply?.endsWith("reply from CLI")));
  assert.ok(built.modelCalls.every(({ model }) => model === "mock-security"));
  const briefed = await post("alice", { threadRef: claimThread(), surfaceBriefing: { name: "Briefing" } }).then(
    waitFor,
  );
  assert.equal(isClaudeCodeModel(briefed.request.model), false);
  await built.modelCredentials.set("anthropic", "test-anthropic-key", "test");
  const active = await post("alice", { threadRef: newThread });
  const desktopSend = await post(
    "alice",
    { threadRef: newThread, midTurn: "steer", text: "hello from desktop" },
    "/api/turn",
    "desktop",
  );
  const activeRun = await waitFor(active);
  assert.equal(activeRun.result?.status, "ok");
  assert.equal(desktopSend.status, 400);
  assert.match(await desktopSend.text(), /Start a new chat/);
  const newSession = await built.sessions.getByThread(newThread);
  assert.ok(newSession);
  await built.sessions.appendMany(
    { sessionId: newSession.id },
    Array.from({ length: 260 }, () => ({
      kind: "AgentMessage" as const,
      text: "existing reply",
      body: { model: "claude-code" },
    })),
  );
  await built.sessions.append(
    { sessionId: newSession.id },
    {
      kind: "AgentMessage",
      text: "exclude this historical !security-risk",
      body: { model: "claude-code" },
    },
  );
  const continued = await post("alice", { threadRef: newThread }).then(waitFor);
  assert.equal(continued.request.model, AUTOMATIC_CLAUDE_CODE_MODEL);
  assert.equal(continued.result?.status, "ok", JSON.stringify(continued.result));
  const counts = (await readFile(join(home, "message-counts"), "utf8")).trimEnd().split("\n").map(Number);
  assert.ok(counts.at(-1)! > 245);
  assert.match(continued.result.reply ?? "", /omitted some earlier messages/);
  const unavailable = await send("!security-screen-unavailable");
  assert.equal(unavailable.result?.status, "refused");
  assert.match(unavailable.result.reason ?? "", /could not screen/);
  assert.equal(unavailable.result?.refusalKind, "claude_code_unsent");
  const refusedHiddenThread = `web:alice:${randomUUID()}`;
  const refusedHidden = await post("alice", {
    threadRef: refusedHiddenThread,
    text: "!security-screen-unavailable",
    ephemeral: true,
  }).then(waitFor);
  assert.equal(refusedHidden.result?.status, "refused");
  assert.equal(await built.sessions.getByThread(refusedHiddenThread), null);
  assert.equal(await built.sessions.hasEphemeralAdmission(testTenant, refusedHiddenThread, "alice"), false);
  const hiddenRecovery = await built.app.queuedRunRecovery(testTenant, refusedHiddenThread, "alice", [
    refusedHidden.id,
  ]);
  assert.deepEqual(hiddenRecovery.drafts, []);
  const hiddenRecoveryQuery = new URLSearchParams({
    threadRef: refusedHiddenThread,
    recover: refusedHidden.id,
    hidden: "1",
  });
  const hiddenRecoveryFor = async (user: string) => {
    const response = await fetch(`${url}/api/runs/active?${hiddenRecoveryQuery}`, {
      headers: { cookie: browserSessionCookie(user) },
    });
    assert.equal(response.status, 200);
    return ((await response.json()) as { recovery: QueuedRunRecovery }).recovery;
  };
  assert.deepEqual(await hiddenRecoveryFor("alice"), {
    drafts: [],
    missing: [],
    settled: [refusedHidden.id],
    hiddenUnsent: [{ id: refusedHidden.id, routeChanged: false }],
  });
  assert.deepEqual(await hiddenRecoveryFor("bob"), { drafts: [], missing: [], settled: [] });
  const refusedHiddenCleanup = await fetch(
    `${url}/api/ephemeral?threadRef=${encodeURIComponent(refusedHiddenThread)}`,
    {
      method: "DELETE",
      headers: { origin: browserSessionDeps.portalUrl, cookie: browserSessionCookie("alice") },
    },
  );
  assert.deepEqual(await refusedHiddenCleanup.json(), { deleted: true });
  assert.equal(await built.runs.get(refusedHidden.id), null);
  const discardedHeldThread = claimThread();
  const discardedHeld = await post("alice", {
    threadRef: discardedHeldThread,
    text: "!security-risk",
    ephemeral: true,
  }).then(waitFor);
  const discardedHeldId = discardedHeld.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(discardedHeldId);
  assert.ok(await built.approvals.get(discardedHeldId));
  const discardHeld = await fetch(`${url}/api/ephemeral?threadRef=${encodeURIComponent(discardedHeldThread)}`, {
    method: "DELETE",
    headers: { origin: browserSessionDeps.portalUrl, cookie: browserSessionCookie("alice") },
  });
  assert.deepEqual(await discardHeld.json(), { deleted: true });
  assert.equal(await built.approvals.get(discardedHeldId), null);

  const firstHiddenThread = claimThread();
  const firstHiddenSession = await built.sessions.getOrCreateByThread(
    firstHiddenThread,
    "dm",
    personalScope("alice"),
    undefined,
    "web",
    { ephemeral: true, ephemeralOwner: "alice" },
    testTenant,
  );
  assert.equal((await built.sessions.getForParticipant(firstHiddenSession.id, "alice"))?.id, firstHiddenSession.id);
  const firstHiddenDiscard = await fetch(`${url}/api/ephemeral?threadRef=${encodeURIComponent(firstHiddenThread)}`, {
    method: "DELETE",
    headers: { origin: browserSessionDeps.portalUrl, cookie: browserSessionCookie("alice") },
  });
  assert.deepEqual(await firstHiddenDiscard.json(), { deleted: true });
  assert.equal(await built.sessions.getByThread(firstHiddenThread), null);

  const heldHiddenThread = claimThread();
  const heldHidden = await post("alice", {
    threadRef: heldHiddenThread,
    text: "!security-risk",
    ephemeral: true,
  }).then(waitFor);
  const heldHiddenId = heldHidden.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(heldHiddenId);
  const replayedHidden = await post("alice", { approved: true }, `/api/approvals/${heldHiddenId}`).then(waitFor);
  assert.equal(replayedHidden.request.ephemeral, true);
  assert.equal(replayedHidden.result?.status, "ok");
  assert.equal((await built.sessions.getByThread(heldHiddenThread))?.ephemeral, true);
  const oversize = await post("alice", { threadRef: claimThread(), text: "x".repeat(205_000) }).then(waitFor);
  assert.equal(oversize.result?.status, "refused");
  assert.match(oversize.result.reason ?? "", /too long.*Shorten/);
  claimRuns = false;
  const queuedForExistingHidden = claimThread();
  const hiddenSession = await built.sessions.getOrCreateByThread(
    queuedForExistingHidden,
    "dm",
    personalScope("alice"),
    undefined,
    "web",
    { ephemeral: true },
    testTenant,
  );
  const queuedOnHidden = await rawPost("alice", { threadRef: queuedForExistingHidden, ephemeral: true });
  await built.sessions.recordEphemeralDiscardAndAbort(testTenant, queuedForExistingHidden);
  claimRuns = true;
  const discardedQueued = await waitFor(queuedOnHidden);
  assert.match(discardedQueued.result?.reason ?? "", /Hidden Chat was discarded/);
  assert.deepEqual(await built.sessions.getItems(hiddenSession.id, { messagesOnly: true }), []);
  claimRuns = false;
  const changedHiddenThread = claimThread();
  const changedHiddenResponse = await post("alice", { threadRef: changedHiddenThread, ephemeral: true });
  assert.equal(changedHiddenResponse.status, 202);
  const regularReplacement = await built.sessions.getOrCreateByThread(
    changedHiddenThread,
    "dm",
    personalScope("alice"),
    undefined,
    "web",
  );
  await assert.rejects(
    built.sessions.getOrCreateByThread(
      changedHiddenThread,
      "dm",
      personalScope("alice"),
      undefined,
      "web",
      { ephemeral: true },
      testTenant,
    ),
    /already a regular chat/,
  );
  claimRuns = true;
  const changedHidden = await waitFor(changedHiddenResponse);
  assert.match(changedHidden.result?.reason ?? "", /already a regular chat/);
  assert.deepEqual(await built.sessions.getItems(regularReplacement.id, { messagesOnly: true }), []);
  claimRuns = false;
  const reservationFreeHidden = `web:alice:${randomUUID()}`;
  const discardBeforeLegacySend = await fetch(
    `${url}/api/ephemeral?threadRef=${encodeURIComponent(reservationFreeHidden)}&confirmAbsent=1`,
    {
      method: "DELETE",
      headers: { cookie: browserSessionCookie("alice"), origin: browserSessionDeps.portalUrl },
    },
  );
  assert.deepEqual(await discardBeforeLegacySend.json(), { deleted: true });
  const legacyHiddenSend = await rawPost("alice", { threadRef: reservationFreeHidden, ephemeral: true });
  assert.equal(legacyHiddenSend.status, 403);
  assert.match(await legacyHiddenSend.text(), /Hidden Chat was discarded/);
  assert.equal(await built.sessions.getByThread(reservationFreeHidden), null);

  const discardedBeforeSend = `web:alice:${randomUUID()}`;
  await reserveHidden("alice", discardedBeforeSend);
  const earlyDiscard = await fetch(`${url}/api/ephemeral?threadRef=${encodeURIComponent(discardedBeforeSend)}`, {
    method: "DELETE",
    headers: { origin: browserSessionDeps.portalUrl, cookie: browserSessionCookie("alice") },
  });
  assert.deepEqual(await earlyDiscard.json(), { deleted: true });
  const retriedReservation = await rawPost("alice", { threadRef: discardedBeforeSend }, "/api/ephemeral");
  assert.equal(retriedReservation.status, 409);
  const lateFirstSend = await post("alice", { threadRef: discardedBeforeSend, ephemeral: true });
  assert.equal(lateFirstSend.status, 403);
  assert.match(await lateFirstSend.text(), /Hidden Chat was discarded/);
  await built.sessions.getOrCreateByThread(discardedBeforeSend, "dm", personalScope("alice"), undefined, "web");
  const regularReplay = await built.app.turn(
    {
      actor: { externalId: "alice" },
      conversation: { kind: "dm", threadRef: discardedBeforeSend },
      origin: { kind: "human" },
      surface: "web",
      async: true,
      text: "regular steer after a discard marker",
    },
    { signalDedupKey: `regular-steer:${randomUUID()}`, tenant: testTenant },
  );
  assert.equal(regularReplay.status, "queued", JSON.stringify(regularReplay));
  if (regularReplay.runId) await built.runs.withdraw(regularReplay.runId);
  const queuedHidden = `web:alice:${randomUUID()}`;
  const hiddenSend = await post("alice", { threadRef: queuedHidden, ephemeral: true });
  assert.equal(hiddenSend.status, 202);
  const hiddenRunId = ((await hiddenSend.json()) as { runId: string }).runId;
  assert.equal(await built.sessions.getByThread(queuedHidden), null);
  const hiddenRun = (await built.runs.get(hiddenRunId))!;
  await built.signals.send(hiddenRunId, {
    kind: "steer",
    text: "late Private follow-up",
    request: {
      actor: { externalId: "alice" },
      conversation: { kind: "dm", threadRef: queuedHidden },
      origin: { kind: "human" },
      surface: "web",
      text: "late Private follow-up",
    },
  });
  const hiddenCleanup = await fetch(`${url}/api/ephemeral?threadRef=${encodeURIComponent(queuedHidden)}`, {
    method: "DELETE",
    headers: { origin: browserSessionDeps.portalUrl, cookie: browserSessionCookie("alice") },
  });
  assert.deepEqual(await hiddenCleanup.json(), { deleted: true });
  assert.equal(await built.runs.get(hiddenRunId), null);
  assert.deepEqual(await built.app.steerRun(hiddenRun, { kind: "steer", text: "stale steer after discard" }), {
    sent: false,
  });
  const activeForThread = built.runs.activeForThread.bind(built.runs);
  const staleLiveRun = t.mock.method(built.runs, "activeForThread", (threadRef: string) =>
    threadRef === queuedHidden
      ? Promise.resolve({ ...hiddenRun, request: { ...hiddenRun.request, model: undefined, modelAccount: "company" } })
      : activeForThread(threadRef),
  );
  try {
    const rejected = await built.app.turn(
      {
        actor: { externalId: "alice" },
        conversation: { kind: "dm", threadRef: queuedHidden },
        origin: { kind: "human" },
        surface: "web",
        modelAccount: "company",
        text: "stale regular steer",
        async: true,
      },
      { tenant: testTenant },
    );
    assert.equal(rejected.status, "refused", JSON.stringify(rejected));
    assert.match(rejected.reason ?? "", /Hidden Chat was discarded/);
  } finally {
    staleLiveRun.mock.restore();
  }
  await built.app.replayOrphanedRunSignals(hiddenRunId, testTenant);
  assert.deepEqual(await built.signals.pending(hiddenRunId), []);
  assert.equal(await built.runs.activeForThread(queuedHidden), null);
  const lateHidden = await post("alice", { threadRef: queuedHidden, ephemeral: true });
  assert.equal(lateHidden.status, 403);
  assert.match(await lateHidden.text(), /Hidden Chat was discarded/);
  await assert.rejects(
    built.sessions.getOrCreateByThread(
      queuedHidden,
      "dm",
      personalScope("alice"),
      undefined,
      "web",
      { ephemeral: true },
      testTenant,
    ),
    /Hidden Chat was discarded/,
  );
  assert.equal(await built.sessions.getByThread(queuedHidden), null);
  const newMixedThread = `web:alice:${randomUUID()}`;
  const desktopFirst = await post("alice", { threadRef: newMixedThread }, "/api/turn", "desktop");
  const browserSecond = await post("alice", { threadRef: newMixedThread, model: "claude-sonnet-5" });
  const queuedWithExpectation = await post("alice", {
    threadRef: newMixedThread,
    expectedChatRoute: "claude-code",
    model: "claude-sonnet-5",
  });
  const pinnedFirstThread = claimThread();
  const firstCli = await post("alice", { threadRef: pinnedFirstThread });
  const { blobId, sizeBytes } = await built.blobTransfer.put(Buffer.from("file-only queued turn"));
  const queuedAttachment = { name: "queued.txt", mimetype: "text/plain", blobId, sizeBytes };
  const secondRegularResponse = await post("alice", {
    threadRef: pinnedFirstThread,
    text: "",
    regularChat: true,
    attachments: [queuedAttachment],
  });
  assert.equal(secondRegularResponse.status, 202);
  claimRuns = true;
  const [firstRegular, secondRegular] = await Promise.all([waitFor(desktopFirst), waitFor(browserSecond)]);
  assert.equal(firstRegular.result?.status, "ok");
  assert.equal((await built.sessions.get(firstRegular.result!.sessionId!))?.claudeCodeChat, false);
  assert.equal(secondRegular.request.model, "claude-sonnet-5");
  assert.equal(secondRegular.request.claudeCodeFallbackModel, "claude-sonnet-5");
  assert.equal(secondRegular.result?.status, "ok");
  assert.notEqual(secondRegular.result?.reply, "reply from CLI");
  const lostRoute = await waitFor(queuedWithExpectation);
  assert.equal(lostRoute.result?.refusalKind, "claude_code_route_changed");
  const [pinnedFirst, refusedRegular] = await Promise.all([waitFor(firstCli), waitFor(secondRegularResponse)]);
  assert.equal(pinnedFirst.result?.reply, "reply from CLI");
  assert.equal(refusedRegular.result?.status, "refused");
  assert.match(refusedRegular.result?.reason ?? "", /Start a new chat/);
  const recoveredFile = await built.app.queuedRunRecovery(testTenant, pinnedFirstThread, "alice", [refusedRegular.id]);
  assert.deepEqual(recoveredFile.drafts[0]?.attachments, [queuedAttachment]);
  const clientTools = [{ name: "ui__test", description: "Test browser tool", inputSchema: { type: "object" } }];
  const clientToolRun = await post("alice", { threadRef: claimThread(), clientTools }).then(waitFor);
  assert.equal(isClaudeCodeModel(clientToolRun.request.model), false);
  const pinnedClientTool = await post("alice", { threadRef: pinnedFirstThread, clientTools });
  assert.equal(pinnedClientTool.status, 400);
  const sharedThread = `web:alice:${randomUUID()}`;
  const pauseFile = join(home, "pause-chat");
  await writeFile(pauseFile, "");
  const beforeShare = post("alice", { threadRef: sharedThread }).then(waitFor);
  let sharedId: string | undefined;
  let sharedFollowUpRunId: string | undefined;
  const strictSendKey = randomUUID();
  let queuedStrictBeforeShare: Response | undefined;
  let queuedDefaultBeforeShare: Response | undefined;
  let queuedBeforeShare: Response | undefined;
  try {
    for (let i = 0; i < 200; i++) {
      if (
        await access(join(home, "chat-active")).then(
          () => true,
          () => false,
        )
      )
        break;
      await delay(10);
    }
    await access(join(home, "chat-active"));
    queuedBeforeShare = await post("alice", { threadRef: sharedThread, model: "not-a-web-model" });
    assert.equal(queuedBeforeShare.status, 202);
    queuedDefaultBeforeShare = await post("alice", { threadRef: sharedThread, text: "default fallback" });
    assert.equal(queuedDefaultBeforeShare.status, 202);
    queuedStrictBeforeShare = await post("alice", {
      threadRef: sharedThread,
      text: "private queued follow-up",
      idempotencyKey: strictSendKey,
      expectedChatRoute: "claude-code",
    });
    assert.equal(queuedStrictBeforeShare.status, 202);
    const shared = await built.sessions.getByThread(sharedThread);
    assert.ok(shared);
    sharedId = shared.id;
    const active = await built.runs.activeForThread(sharedThread);
    assert.ok(active);
    await built.sessions.shareChat(
      testTenant,
      shared.id,
      [shared.id],
      ["bob"],
      sharedChatScope(sharedThread),
      new Map(),
      new Map([
        [sharedThread, { conversation: { ...active.request.conversation, kind: "group", channelRef: sharedThread } }],
      ]),
    );
    const prior = (await queuedStrictBeforeShare.clone().json()) as { runId: string };
    const sameSend = {
      threadRef: sharedThread,
      text: "private queued follow-up",
      idempotencyKey: strictSendKey,
      expectedChatRoute: "claude-code",
    };
    const retryAfterShare = await post("alice", sameSend);
    assert.equal(retryAfterShare.status, 202);
    assert.deepEqual(await retryAfterShare.json(), { status: "queued", runId: prior.runId });
    assert.equal((await post("bob", sameSend)).status, 409);
    const sent = await post(
      "alice",
      { kind: "steer", threadRef: sharedThread, text: "Shared follow-up" },
      `/api/runs/${active.id}/signal`,
    );
    assert.equal(sent.status, 200, await sent.clone().text());
    sharedFollowUpRunId = ((await sent.json()) as { queuedRunId: string }).queuedRunId;
  } finally {
    await unlink(pauseFile);
  }
  const duringShare = await beforeShare;
  assert.equal(duringShare.result?.status, "refused");
  assert.ok(
    !(await built.sessions.getItems(sharedId!)).some(
      (item) => item.kind === "AgentMessage" && item.body.model === "claude-code",
    ),
  );
  assert.ok(sharedFollowUpRunId);
  assert.ok(queuedBeforeShare);
  const rerouted = await waitFor(queuedBeforeShare);
  assert.equal(isClaudeCodeModel(rerouted.request.model), false);
  assert.equal(rerouted.result?.status, "refused");
  assert.equal(rerouted.result?.refusalKind, "claude_code_route_changed");
  assert.ok(queuedDefaultBeforeShare);
  const defaultFallback = await waitFor(queuedDefaultBeforeShare);
  assert.equal(defaultFallback.request.claudeCodeFallbackModel, null);
  assert.equal(isClaudeCodeModel(defaultFallback.request.model), false);
  assert.ok(queuedStrictBeforeShare);
  const strictRefusal = await waitFor(queuedStrictBeforeShare);
  assert.equal(strictRefusal.result?.refusalKind, "claude_code_route_changed");
  assert.equal((await built.app.getRun(strictRefusal.id, "alice"))?.input?.text, "private queued follow-up");
  assert.equal(await built.app.getRun(strictRefusal.id, "bob"), null);
  const lockProbe = createPgPool(config.databaseUrl!);
  let sharedResponse: Response;
  try {
    sharedResponse = await createPostgresAdvisoryLock(lockProbe).withLock(
      ephemeralDiscardLockKey(testTenant.id, sharedThread),
      () =>
        Promise.race([
          post("alice", { threadRef: sharedThread, text: "Continue the shared chat" }),
          delay(3_000, undefined, { ref: false }).then(() => assert.fail("shared send waited for the discard lock")),
        ]),
    );
  } finally {
    await lockProbe.close();
  }
  const sharedBrowserTurn = await waitFor(sharedResponse);
  assert.equal(sharedBrowserTurn.request.conversation.kind, "group");
  assert.equal(sharedBrowserTurn.request.conversation.channelRef, sharedThread);
  assert.equal(isClaudeCodeModel(sharedBrowserTurn.request.model), false);
  assert.ok(built.signals);
  const steerKey = `recovered-steer-${randomUUID()}`;
  const steerIdempotencyKey = `web:alice:${steerKey}`;
  const persistedSteer = await built.signals.send(sharedBrowserTurn.id, {
    kind: "steer",
    dedupeKey: steerIdempotencyKey,
    request: {
      surface: "web",
      actor: { externalId: "alice" },
      conversation: { kind: "group", threadRef: sharedThread },
      idempotencyKey: steerIdempotencyKey,
      text: "already delivered with a lost HTTP reply",
    },
  });
  assert.ok(persistedSteer);
  await built.signals.acknowledge(sharedBrowserTurn.id, persistedSteer);
  const steerNonce = `send:${steerKey}`;
  const recoveredSteer = await built.app.queuedRunRecovery(testTenant, sharedThread, "alice", [steerNonce]);
  assert.deepEqual(recoveredSteer, { settled: [steerNonce], missing: [], drafts: [] });
  const wrongSteerThread = await built.app.queuedRunRecovery(testTenant, claimThread(), "alice", [steerNonce]);
  assert.deepEqual(wrongSteerThread, { settled: [], missing: [steerNonce], drafts: [] });
  const replayKey = `replayed-steer-${randomUUID()}`;
  const replayDedupe = `web:alice:${replayKey}`;
  const replayedSteer = await built.signals.send(sharedBrowserTurn.id, {
    kind: "steer",
    dedupeKey: replayDedupe,
    request: {
      surface: "web",
      actor: { externalId: "alice" },
      conversation: { kind: "group", threadRef: sharedThread },
      idempotencyKey: replayDedupe,
      text: "private queued follow-up",
    },
  });
  assert.ok(replayedSteer);
  await built.signals.acknowledge(sharedBrowserTurn.id, replayedSteer, { kind: "replayed", runId: strictRefusal.id });
  const replayNonce = `send:${replayKey}`;
  const replayRecovery = await built.app.queuedRunRecovery(testTenant, sharedThread, "alice", [replayNonce]);
  assert.deepEqual(replayRecovery.settled, [replayNonce]);
  assert.equal(replayRecovery.drafts[0]?.text, "private queued follow-up");
  assert.equal(replayRecovery.drafts[0]?.runId, strictRefusal.id);
  const stalePrivateTurn = await built.runs.enqueue({
    sessionId: sharedThread,
    request: {
      ...sharedBrowserTurn.request,
      model: AUTOMATIC_CLAUDE_CODE_MODEL,
      text: "queued as private, raced with sharing",
      displayText: undefined,
      conversation: { kind: "dm", threadRef: sharedThread, audience: [] },
    },
  });
  const stalePrivateResult = await built.runs.waitFor(stalePrivateTurn.run.id, 20_000);
  assert.equal(stalePrivateResult.result?.refusalKind, "claude_code_route_changed");
  const recoveredOnReload = (user: string, token = strictRefusal.id) =>
    fetch(`${url}/api/runs/active?threadRef=${encodeURIComponent(sharedThread)}&recover=${encodeURIComponent(token)}`, {
      headers: { cookie: browserSessionCookie(user) },
    }).then(async (response) => (await response.json()) as { recovery: QueuedRunRecovery });
  assert.deepEqual((await recoveredOnReload("alice")).recovery.drafts, [
    {
      id: strictRefusal.id,
      text: "private queued follow-up",
      reason: "This chat is shared. Start a personal chat to send using Claude Code.",
      routeChanged: true,
    },
  ]);
  const malformedRecovery = new URLSearchParams({ threadRef: sharedThread, recoverOnly: "1" });
  for (let i = 0; i < 120; i++) malformedRecovery.append("recover", i.toString(16).padStart(36, "-"));
  malformedRecovery.append("recover", strictRefusal.id);
  const recoveredFromBatch = await fetch(`${url}/api/runs/active?${malformedRecovery}`, {
    headers: { cookie: browserSessionCookie("alice") },
  }).then(async (response) => (await response.json()) as { recovery: QueuedRunRecovery });
  assert.deepEqual(recoveredFromBatch.recovery.settled, [strictRefusal.id]);
  const beforeResponse = await recoveredOnReload("alice", `send:${strictSendKey}`);
  assert.deepEqual(beforeResponse.recovery.settled, [`send:${strictSendKey}`]);
  assert.equal(beforeResponse.recovery.drafts[0]?.text, "private queued follow-up");
  for (const ids of [
    [strictRefusal.id, `send:${strictSendKey}`],
    [`send:${strictSendKey}`, strictRefusal.id],
  ]) {
    const query = new URLSearchParams({ threadRef: sharedThread });
    for (const id of ids) query.append("recover", id);
    const response = await fetch(`${url}/api/runs/active?${query}`, {
      headers: { cookie: browserSessionCookie("alice") },
    });
    assert.deepEqual(((await response.json()) as { recovery: QueuedRunRecovery }).recovery.drafts, [
      { ...beforeResponse.recovery.drafts[0], id: `send:${strictSendKey}`, runId: strictRefusal.id },
    ]);
  }
  assert.deepEqual((await recoveredOnReload("bob")).recovery.drafts, []);

  const sharedFollowUp = await built.runs.waitFor(sharedFollowUpRunId, 20_000);
  assert.equal(isClaudeCodeModel(sharedFollowUp.request.model), false);
  assert.deepEqual(await built.app.regenerateTitle(sharedId!, "alice"), { title: "Shared conversation summary" });
  const fork = await built.app.forkSession(sharedId!, "bob");
  assert.ok(fork);
  assert.ok(fork.items.some((item) => item.kind === "UserMessage" && item.body.model === "claude-code"));
  assert.equal(await routeFor("bob", fork.session.threadRef), null);
  const resumedFork = await post("bob", { threadRef: fork.session.threadRef }).then(waitFor);
  assert.equal(isClaudeCodeModel(resumedFork.request.model), false);
  const shareDuringAuthThread = claimThread();
  const shareDuringAuth = await built.sessions.getOrCreateByThread(
    shareDuringAuthThread,
    "dm",
    personalScope("alice"),
    undefined,
    "web",
  );
  const pauseAuth = join(home, "pause-auth");
  const countsBeforeShare = await readFile(join(home, "message-counts"), "utf8");
  const checksBeforeShare = await readFile(authChecks, "utf8");
  await writeFile(pauseAuth, "");
  const authInterrupted = post("alice", { threadRef: shareDuringAuthThread }).then(waitFor);
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await readFile(authChecks, "utf8")) !== checksBeforeShare) break;
      await delay(20);
    }
    assert.notEqual(await readFile(authChecks, "utf8"), checksBeforeShare);
    await built.sessions.shareChat(
      testTenant,
      shareDuringAuth.id,
      [shareDuringAuth.id],
      ["bob"],
      sharedChatScope(shareDuringAuthThread),
      new Map(),
    );
  } finally {
    await unlink(pauseAuth);
  }
  assert.equal((await authInterrupted).result?.status, "refused");
  assert.equal(await readFile(join(home, "message-counts"), "utf8"), countsBeforeShare);
  await writeFile(join(home, "signed-out"), "");
  const beforeReadiness = await readFile(authChecks, "utf8");
  assert.equal((await fetch(`${url}/readyz`)).status, 200);
  assert.equal(await readFile(authChecks, "utf8"), beforeReadiness);
  assert.equal(await status("alice"), "sign_in_required");
  const signedOutThread = claimThread();
  const refused = await post("alice", { threadRef: signedOutThread }).then(waitFor);
  assert.equal(refused.result?.refusalKind, "claude_code_unsent");
  assert.equal(await built.sessions.getByThread(signedOutThread), null);
  assert.match(
    refused.result && "reason" in refused.result ? (refused.result.reason ?? "") : "",
    /Sign in to Claude Code/,
  );
  const threadRef = `web:alice:${randomUUID()}`;
  const forgetThread = claimThread();
  await built.sessions.getOrCreateByThread(forgetThread, "dm", personalScope("alice"), undefined, "web", {
    fireAndForget: true,
  });
  assert.equal(await routeFor("alice", forgetThread), null);
  assert.equal((await post("alice", { threadRef: forgetThread, model: "claude-code" })).status, 403);
  const side = await built.sessions.getOrCreateByThread(threadRef, "dm", personalScope("alice"), undefined, "web");
  await built.sessions.updateForkProvenance(side.id, {
    forkedFrom: { sessionId: finished.result!.sessionId! },
    forkBoundarySeq: 1,
    sideChat: { entrySeq: 1, quote: "hello", occurrence: 0, expanded: false },
  });
  assert.equal((await post("alice", { threadRef, model: "claude-code" })).status, 403);
  const standard = await post("alice", { threadRef }).then(waitFor);
  assert.equal(isClaudeCodeModel(standard.request.model), false);
  const heldLegacyThread = claimThread();
  const heldLegacy = await built.sessions.getOrCreateByThread(
    heldLegacyThread,
    "dm",
    personalScope("alice"),
    undefined,
    "web",
  );
  assert.equal(await routeFor("alice", heldLegacyThread), "claude-code");
  await built.approvals.put("legacy-standard-held", {
    sessionId: heldLegacy.id,
    command: "security-screen",
    kind: "input",
    blocksInput: true,
  });
  assert.equal(await routeFor("alice", heldLegacyThread), null);
  const legacyThread = `web:alice:${randomUUID()}`;
  const legacy = await built.sessions.getOrCreateByThread(legacyThread, "dm", personalScope("alice"), undefined, "web");
  await built.sessions.append(
    { sessionId: legacy.id },
    { kind: "UserMessage", author: "alice", text: "existing history" },
  );
  assert.equal(await routeFor("alice", legacyThread), null);
  assert.equal((await post("alice", { threadRef: legacyThread, model: "claude-code" })).status, 403);
  const oldWorkerThread = claimThread();
  const oldWorkerSession = await built.sessions.getOrCreateByThread(
    oldWorkerThread,
    "dm",
    personalScope("alice"),
    undefined,
    "web",
  );
  assert.equal(await routeFor("alice", oldWorkerThread), "claude-code");
  const pool = createPgPool(config.databaseUrl!);
  try {
    await pool.forTenant(testTenant).transaction(async (client) => {
      await client.query(
        `WITH inserted AS (
           INSERT INTO items (tenant_id, session_id, seq, kind, body, created_at)
           VALUES ($1, $2, 0, 'UserMessage', '{}', now())
         )
         UPDATE sessions SET messages = 1 WHERE tenant_id = $1 AND id = $2`,
        [testTenant.id, oldWorkerSession.id],
      );
    });
  } finally {
    await pool.close();
  }
  assert.equal(await routeFor("alice", oldWorkerThread), null);
  assert.equal((await built.sessions.getByThread(oldWorkerThread))?.claudeCodeChat, false);
  const staleSelection = { threadRef: legacyThread, model: AUTOMATIC_CLAUDE_CODE_MODEL, text: "hello" };
  assert.equal((await sourcePost("/v1/web/turn", staleSelection)).status, 403);
  assert.equal((await post("alice", staleSelection, "/api/turn", "desktop")).status, 403);
  assert.equal((await post("alice", staleSelection)).status, 403);
  const staleAutomatic = await post("alice", { threadRef: legacyThread, expectedChatRoute: "claude-code" });
  assert.equal(staleAutomatic.status, 409);
  assert.match(await staleAutomatic.text(), /claude_code_route_changed/);
  const continuedLegacy = await post("alice", { threadRef: legacyThread }).then(waitFor);
  assert.equal(isClaudeCodeModel(continuedLegacy.request.model), false);
  await unlink(join(home, "signed-out"));
  await writeFile(pauseFile, "");
  try {
    const delayedSend = { threadRef: claimThread(), idempotencyKey: randomUUID() };
    const deadline = await post("alice", delayedSend).then(waitFor);
    assert.equal(deadline.result?.status, "refused");
    assert.match(deadline.result.reason ?? "", /turn's time limit/);
    assert.ok(deadline.result.sessionId);
    const items = await built.sessions.getItems(deadline.result.sessionId, { messagesOnly: true });
    assert.equal(items.filter((item) => item.kind === "UserMessage").length, 1);
    const sameSend = await post("alice", delayedSend);
    assert.equal(sameSend.status, 202, await sameSend.clone().text());
    assert.deepEqual(await sameSend.json(), { status: "queued", runId: deadline.id });
  } finally {
    await unlink(pauseFile);
    await rm(join(home, "chat-active"), { recursive: true, force: true });
  }
  await writeFile(pauseFile, "");
  try {
    const stopping = await post("alice", { threadRef: claimThread() });
    assert.equal(stopping.status, 202);
    const { runId } = (await stopping.json()) as { runId: string };
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        await access(join(home, "chat-active")).then(
          () => true,
          () => false,
        )
      )
        break;
      await delay(20);
    }
    await access(join(home, "chat-active"));
    assert.equal((await post("alice", { kind: "abort" }, `/api/runs/${runId}/signal`)).status, 200);
    const stopped = await built.runs.waitFor(runId, 20_000);
    assert.equal(stopped.result?.stopped, true);
    const stoppedItems = await built.sessions.getItems(stopped.result!.sessionId!, { turnId: runId });
    assert.ok(stoppedItems.some((item) => item.kind === "Stop"));
  } finally {
    await unlink(pauseFile);
    await rm(join(home, "chat-active"), { recursive: true, force: true });
  }

  const discardedActiveThread = claimThread();
  await writeFile(pauseFile, "");
  try {
    const runningHidden = await post("alice", { threadRef: discardedActiveThread, ephemeral: true });
    assert.equal(runningHidden.status, 202);
    const { runId } = (await runningHidden.json()) as { runId: string };
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        await access(join(home, "chat-active")).then(
          () => true,
          () => false,
        )
      )
        break;
      await delay(20);
    }
    await access(join(home, "chat-active"));
    const response = await fetch(`${url}/api/ephemeral?threadRef=${encodeURIComponent(discardedActiveThread)}`, {
      method: "DELETE",
      headers: { origin: browserSessionDeps.portalUrl, cookie: browserSessionCookie("alice") },
    });
    assert.deepEqual(await response.json(), { deleted: true });
    assert.equal(await built.runs.get(runId), null);
    assert.equal(await built.sessions.getByThread(discardedActiveThread), null);
  } finally {
    await unlink(pauseFile);
    await rm(join(home, "chat-active"), { recursive: true, force: true });
  }

  await writeFile(join(home, "hold-normal-output"), "");
  try {
    const reply = await runClaudeCode(
      { bin, home, path: process.env.PATH, owner: "alice", tenant: TEST_TENANT },
      JSON.stringify([{ role: "user", text: "hello" }]),
      { signal: AbortSignal.timeout(3_000), dispatch: async (spawn) => spawn() },
    );
    assert.equal(reply, "reply from CLI");
  } finally {
    await unlink(join(home, "hold-normal-output"));
  }

  await writeFile(pauseFile, "");
  await writeFile(join(home, "hold-output"), "");
  const startedAt = performance.now();
  try {
    await assert.rejects(
      runClaudeCode(
        { bin, home, path: process.env.PATH, owner: "alice", tenant: TEST_TENANT },
        JSON.stringify([{ role: "user", text: "hello" }]),
        { signal: AbortSignal.timeout(600), dispatch: async (spawn) => spawn() },
      ),
      { name: "TimeoutError" },
    );
    assert.ok(
      performance.now() - startedAt < 5000,
      "a deadline abort must release the caller while output is held open",
    );
  } finally {
    await unlink(join(home, "hold-output"));
    await unlink(pauseFile);
    await rm(join(home, "chat-active"), { recursive: true, force: true });
  }

  await writeFile(pauseFile, "");
  try {
    await assert.rejects(
      runClaudeCode(
        { bin, home, path: process.env.PATH, owner: "alice", tenant: TEST_TENANT },
        JSON.stringify([{ role: "user", text: "hello" }]),
        {
          authChecked: true,
          signal: new AbortController().signal,
          dispatch: async (launch) => {
            await launch();
            for (let attempt = 0; attempt < 100; attempt++) {
              if (
                await access(join(home, "chat-active")).then(
                  () => true,
                  () => false,
                )
              )
                break;
              await delay(20);
            }
            await access(join(home, "chat-active"));
            throw new Error("dispatch failed after launch");
          },
        },
      ),
      /dispatch failed after launch/,
    );
    await unlink(pauseFile);
    await rm(join(home, "chat-active"), { recursive: true, force: true });
    const next = await post("alice", { threadRef: claimThread() }).then(waitFor);
    assert.equal(next.result?.status, "ok");
  } finally {
    await rm(pauseFile, { force: true });
    await rm(join(home, "chat-active"), { recursive: true, force: true });
  }

  for (const recovery of ["private", "shared", "withoutPrivacy"]) {
    claimRuns = false;
    const replayThread = claimThread();
    const replayRequest = await post("alice", { threadRef: replayThread, text: "!security-screen-unavailable" });
    assert.equal(replayRequest.status, 202);
    const { runId: replayId } = (await replayRequest.json()) as { runId: string };
    const replayLease = await built.runs.claimById(replayId, "interrupted-reply-worker", 500);
    assert.ok(replayLease?.leaseToken);
    const persisted = await built.sessions.getOrCreateByThread(
      replayThread,
      "dm",
      personalScope("alice"),
      undefined,
      "web",
    );
    const replayWriter = { sessionId: persisted.id, turnId: replayId, runLeaseToken: replayLease.leaseToken };
    await built.sessions.append(
      { ...replayWriter, claudeCodeChat: true },
      { kind: "UserMessage", author: "alice", text: "!security-screen-unavailable" },
    );
    const savedReply = await built.sessions.append(
      { ...replayWriter, claudeCodeReplySaved: true },
      { kind: "AgentMessage", text: "already saved", body: { model: "claude-code" } },
    );
    if (recovery === "private") {
      const fork = await built.sessions.getOrCreateByThread(
        claimThread(),
        "dm",
        personalScope("alice"),
        undefined,
        "web",
      );
      const copyPool = createPgPool(config.databaseUrl!);
      try {
        await copyPool.forTenant(testTenant).q(
          `INSERT INTO items (tenant_id, session_id, seq, kind, body, text, turn_id, created_at)
             SELECT tenant_id, $3, seq + 100, kind, body, text, turn_id, created_at
             FROM items WHERE tenant_id = $1 AND session_id = $2 AND seq = $4`,
          [testTenant.id, persisted.id, fork.id, savedReply.seq],
        );
      } finally {
        await copyPool.close();
      }
    }
    if (recovery === "shared") {
      await built.sessions.shareChat(
        testTenant,
        persisted.id,
        [persisted.id],
        ["bob"],
        sharedChatScope(replayThread),
        new Map(),
      );
    }
    delete process.env.CLAUDE_CODE_BIN;
    const isolatedReaper =
      recovery === "withoutPrivacy"
        ? createPostgresRunStore(config.databaseUrl!, { claudeCodeTenant: testTenant.id })
        : null;
    try {
      const reap = isolatedReaper?.runs ?? built.runs;
      await delay(Math.max(0, replayLease.leaseExpiresAt! - Date.now() + 1));
      for (let attempt = 0; attempt < 50; attempt++) {
        await reap.reapExpired({ maxAgeMs: 0 });
        if ((await built.runs.get(replayId))?.status === "done") break;
        await delay(20);
      }
      assert.equal((await built.runs.get(replayId))?.status, "done");
      claimRuns = true;
      const replayed = await built.runs.waitFor(replayId, 20_000);
      assert.equal(replayed.result?.status, recovery === "private" ? "ok" : "refused");
      assert.equal(replayed.result?.reply, recovery === "private" ? "already saved" : undefined);
      if (recovery === "private") {
        assert.equal(replayed.result?.sessionId, persisted.id);
        assert.equal(replayed.result?.sourceAssistantEntrySeq, savedReply.seq);
      }
    } finally {
      await isolatedReaper?.close();
      process.env.CLAUDE_CODE_BIN = bin;
    }
  }

  const queuedThread = claimThread();
  await writeFile(pauseFile, "");
  let queuedRunId: string;
  try {
    const sending = await post("alice", { threadRef: queuedThread });
    assert.equal(sending.status, 202);
    const { runId } = (await sending.json()) as { runId: string };
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        await access(join(home, "chat-active")).then(
          () => true,
          () => false,
        )
      )
        break;
      await delay(20);
    }
    await access(join(home, "chat-active"));
    const nativeFollowUp = await post(
      "alice",
      { kind: "steer", threadRef: queuedThread, text: "unsupported follow-up" },
      `/api/runs/${runId}/signal`,
      "desktop",
    );
    assert.equal(nativeFollowUp.status, 409);
    assert.match(await nativeFollowUp.text(), /Start a new chat/);
    const forged = await built.app.signalRun(
      runId,
      {
        kind: "steer",
        text: "hello",
        request: {
          surface: "web",
          clientSurface: "browser",
          model: "claude-code",
          actor: { externalId: "alice" },
          conversation: { kind: "dm", threadRef: queuedThread },
          origin: { kind: "human" },
          text: "hello",
        },
      },
      "alice",
    );
    assert.deepEqual(forged, { accepted: false, reason: "not_steerable" });
    const signal = await post("alice", { kind: "steer", text: "hello" }, `/api/runs/${runId}/signal`);
    assert.equal(signal.status, 200, await signal.clone().text());
    queuedRunId = ((await signal.json()) as { queuedRunId: string }).queuedRunId;
    assert.ok(queuedRunId);
  } finally {
    await unlink(pauseFile);
  }
  const queuedAsChat = await built.runs.waitFor(queuedRunId, 20_000);
  assert.equal(queuedAsChat.request.model, AUTOMATIC_CLAUDE_CODE_MODEL);
  assert.equal(queuedAsChat.result?.status, "ok");

  const retryThread = claimThread();
  const retrySession = await built.sessions.getOrCreateByThread(
    retryThread,
    "dm",
    personalScope("alice"),
    undefined,
    "web",
  );
  const append = built.sessions.append.bind(built.sessions);
  let failReplyOnce = true;
  built.sessions.append = async (writer, entry) => {
    if (writer.sessionId === retrySession.id && entry.kind === "AgentMessage" && failReplyOnce) {
      failReplyOnce = false;
      throw Object.assign(new Error("temporary database failure"), { code: "40001" });
    }
    return append(writer, entry);
  };
  try {
    const retriedReply = await post("alice", { threadRef: retryThread }).then((response) => waitFor(response, 30_000));
    assert.equal(retriedReply.result?.status, "ok");
    assert.ok(retriedReply.attempts >= 2);
    const transcript = await built.sessions.getItems(retrySession.id, { messagesOnly: true });
    assert.equal(transcript.filter((item) => item.kind === "UserMessage").length, 1);
  } finally {
    built.sessions.append = append;
  }

  const pairedThread = claimThread();
  const pairedStart = await post("alice", { threadRef: pairedThread }).then(waitFor);
  assert.equal(pairedStart.result?.status, "ok");
  await built.sessions.append(
    { sessionId: pairedStart.result.sessionId! },
    { kind: "AgentMessage", text: "!history-pair" },
  );
  const paired = await post("alice", { threadRef: pairedThread, text: "!current-pair" }).then(waitFor);
  assert.equal(paired.result?.status, "ok");
  const pairedSession = await built.sessions.getByThread(pairedThread);
  assert.ok(pairedSession);
  const revisionWriter = { sessionId: pairedSession.id };
  const superseded = await built.sessions.append(revisionWriter, { kind: "AgentMessage", text: "superseded reply" });
  await built.sessions.append(revisionWriter, {
    kind: "Retraction",
    targetSeq: superseded.seq,
    body: { action: "edited", text: "edited reply" },
  });
  const revision = await post("alice", { threadRef: pairedThread, text: "!revision-check" }).then(waitFor);
  assert.equal(revision.result?.status, "ok");
  const longFollowUp = await post("alice", {
    threadRef: pairedThread,
    text: "long follow-up ".repeat(1400),
  }).then(waitFor);
  assert.equal(longFollowUp.result?.status, "ok");
  assert.equal((await readFile(join(home, "message-counts"), "utf8")).trimEnd().split("\n").at(-1), "1");
  const oversizedHistoryThread = claimThread();
  const oversizedHistoryStart = await post("alice", { threadRef: oversizedHistoryThread }).then(waitFor);
  assert.equal(oversizedHistoryStart.result?.status, "ok");
  await built.sessions.append(
    { sessionId: oversizedHistoryStart.result.sessionId! },
    { kind: "AgentMessage", text: "prior long reply ".repeat(1400) },
  );
  const oversizedReply = await built.sessions.append(
    { sessionId: oversizedHistoryStart.result.sessionId! },
    { kind: "AgentMessage", text: "界".repeat(400_000) },
  );
  const boundedPage = await built.sessions.claudeCodeHistoryPage(
    testTenant,
    oversizedHistoryStart.result.sessionId!,
    undefined,
    128,
    1024 * 1024,
  );
  assert.equal(boundedPage.length, 1);
  assert.equal(boundedPage[0]?.seq, oversizedReply.seq);
  assert.equal(boundedPage[0]?.text?.length, 400_000);
  const shortFollowUp = await post("alice", { threadRef: oversizedHistoryThread }).then(waitFor);
  assert.equal(shortFollowUp.result?.status, "ok");
  assert.match(
    shortFollowUp.result.reply ?? "",
    /omitted some earlier messages because they did not fit within one screening request/,
  );
  assert.doesNotMatch(shortFollowUp.result.reply ?? "", /did not pass screening/);
  const savedAnswer = await built.sessions.getItem(
    oversizedHistoryStart.result.sessionId!,
    shortFollowUp.result.sourceAssistantEntrySeq!,
  );
  assert.equal(savedAnswer?.text, "reply from CLI");
  assert.match(String(savedAnswer?.body.claudeCodeHistoryNotice), /screening request/);

  const slowHistoryThread = claimThread();
  const initial = await post("alice", { threadRef: slowHistoryThread }).then(waitFor);
  assert.equal(initial.result?.status, "ok");
  await built.sessions.append(
    { sessionId: initial.result.sessionId! },
    { kind: "AgentMessage", text: "!security-screen-hang" },
  );
  const beforeScreenTimeout = await readFile(authChecks, "utf8");
  const historyTimeout = await post("alice", { threadRef: slowHistoryThread }).then(waitFor);
  assert.equal(historyTimeout.result?.status, "refused");
  assert.match(historyTimeout.result.reason ?? "", /turn's time limit/);
  assert.equal((await readFile(authChecks, "utf8")).slice(beforeScreenTimeout.length), "check\n");
  const inboundTimeout = await post("alice", {
    threadRef: claimThread(),
    text: "!security-screen-hang",
  }).then(waitFor);
  assert.equal(inboundTimeout.result?.status, "refused");
  assert.match(inboundTimeout.result.reason ?? "", /turn's time limit/);
  assert.equal((await readFile(authChecks, "utf8")).slice(beforeScreenTimeout.length), "check\ncheck\n");
  const removedStopThread = claimThread();
  const staleStop = await post("alice", { threadRef: removedStopThread, text: "stop", stopOnly: true });
  assert.equal(staleStop.status, 200);
  assert.deepEqual(await staleStop.json(), { status: "silent", steered: true, stopped: false });
  assert.equal(await built.sessions.getByThread(removedStopThread), null);
  assert.equal(await built.runs.activeForThread(removedStopThread), null);
  const literalStopThread = claimThread();
  const beforeLiteralStop = await post("alice", { threadRef: literalStopThread }).then(waitFor);
  assert.equal(beforeLiteralStop.result?.status, "ok");
  const literalStop = await post("alice", { threadRef: literalStopThread, text: "stop" }).then(waitFor);
  assert.equal(literalStop.result?.status, "ok", JSON.stringify(literalStop.result));
  assert.equal(literalStop.request.text, "stop");
  const declineThread = claimThread();
  const beforeDisable = await post("alice", { threadRef: declineThread, text: "!security-risk" }).then(waitFor);
  const declineId = beforeDisable.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(declineId);
  claimRuns = false;
  const pendingAtDisableResponse = await rawPost("alice", { threadRef: pairedThread, text: "work to stop" });
  assert.equal(pendingAtDisableResponse.status, 202, await pendingAtDisableResponse.clone().text());
  const { runId: pendingAtDisable } = (await pendingAtDisableResponse.json()) as { runId: string };
  const queuedAtDisable = await built.runs.get(pendingAtDisable);
  assert.ok(queuedAtDisable);
  assert.equal((await built.app.getRun(pendingAtDisable, "alice"))?.waitingForClaudeCode, true);
  const savedRequest = { ...queuedAtDisable.request, claudeCodeReplySaved: true };
  const savedReply = (await built.runs.enqueue({ sessionId: pairedThread, request: savedRequest })).run;
  const savedStatus = await built.app.getRun(savedReply.id, "alice");
  assert.equal(savedStatus?.status, "pending");
  assert.equal(savedStatus.waitingForClaudeCode, undefined);
  process.env.CLAUDE_CODE_OWNER = "bob";
  try {
    const halted = await post("alice", { threadRef: pairedThread, text: "Stop!", expectedChatRoute: "claude-code" });
    assert.equal(halted.status, 200);
    assert.deepEqual(await halted.json(), { status: "silent", steered: true, stopped: true });
    assert.equal(await built.runs.get(pendingAtDisable), null);
    for (const key of Object.keys(env)) delete process.env[key];
    const idle = await post("alice", { threadRef: pairedThread, text: "stop" }, "/api/turn", "desktop");
    assert.deepEqual(await idle.json(), { status: "silent", steered: true, stopped: false });
    claimRuns = true;
    await built.config.setIndividualModelAuth(true);
    try {
      const ownerWithoutProfile = await fetch(`${url}/me`, { headers: { cookie: browserSessionCookie("alice") } });
      const mode = (await ownerWithoutProfile.json()) as { claudeCodeOwner?: true; claudeCodeChat?: true };
      assert.equal(mode.claudeCodeOwner, true);
      assert.equal(mode.claudeCodeChat, undefined);
    } finally {
      await built.config.setIndividualModelAuth(false);
    }
    assert.equal((await post("alice", { approved: true }, `/api/approvals/${declineId}`, "desktop")).status, 403);
    claimRuns = false;
    const declineResponse = await post("alice", { approved: false }, `/api/approvals/${declineId}`, "desktop");
    assert.equal(declineResponse.status, 202, await declineResponse.clone().text());
    const { runId: declineRunId } = (await declineResponse.clone().json()) as { runId: string };
    const declineStatus = await built.app.getRun(declineRunId, "alice");
    assert.equal(declineStatus?.status, "pending");
    assert.equal(declineStatus.waitingForClaudeCode, undefined);
    claimRuns = true;
    const declined = await waitFor(declineResponse);
    assert.equal(declined.result?.status, "refused");
    assert.match(declined.result.reason ?? "", /declined/i);
    const pinnedTranscript = await fetch(`${url}/api/sessions/${paired.result?.sessionId}`, {
      headers: { cookie: browserSessionCookie("alice") },
    });
    assert.equal(pinnedTranscript.status, 200);
    const pinnedSession = (await pinnedTranscript.json()) as { session: { claudeCodeRoute?: string } };
    assert.equal(pinnedSession.session.claudeCodeRoute, "unavailable");
    assert.deepEqual(await chatEntry("alice", "desktop"), { canOpenChat: true });
    assert.deepEqual(await chatEntry("bob"), { canOpenChat: false });
    const preservedThread = pairedThread;
    assert.equal(await routeFor("alice", preservedThread), "claude-code");
    const unavailableChat = await post("alice", { threadRef: preservedThread });
    assert.equal(unavailableChat.status, 503);
    assert.match(await unavailableChat.text(), /Claude Code is unavailable/);
  } finally {
    claimRuns = true;
    Object.assign(process.env, env);
  }
  const replacementThread = claimThread();
  const originalHold = await post("alice", { threadRef: replacementThread, text: "!security-risk" }).then(waitFor);
  const originalId = originalHold.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(originalId);
  const replacementHold = await post("alice", {
    threadRef: replacementThread,
    text: "!security-risk replacement",
    declinePendingApprovals: true,
  }).then(waitFor);
  const replacementId = replacementHold.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(replacementId && replacementId !== originalId);
  assert.equal(await built.app.getApproval(originalId, "alice"), null);
  assert.ok(await built.app.getApproval(replacementId, "alice"));
  const heldFirstThread = claimThread();
  const heldFirst = await post("alice", { threadRef: heldFirstThread, text: "!security-risk" }).then(waitFor);
  const heldFirstId = heldFirst.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(heldFirstId && heldFirst.result?.sessionId);
  await built.sessions.append(
    { sessionId: heldFirst.result.sessionId },
    { kind: "UserMessage", author: "alice", text: "hello from desktop" },
  );
  assert.equal(await routeFor("alice", heldFirstThread), "claude-code");
  const approvedFirst = await post("alice", {
    threadRef: heldFirstThread,
    text: "!security-risk",
    approval: { approved: true, requestId: heldFirstId },
  }).then(waitFor);
  assert.match(
    approvedFirst.result?.reply ?? "",
    /omitted some earlier messages that did not pass screening[.][\s\S]*reply from CLI$/,
  );
  const cron = await post("alice", { threadRef: claimThread(), regularChat: true }).then(waitFor);
  assert.equal(isClaudeCodeModel(cron.request.model), false);
  const heldRegularThread = claimThread();
  const attachment = await built.blobTransfer.put(Buffer.from("!security-risk"));
  const heldRegular = await post("alice", {
    threadRef: heldRegularThread,
    regularChat: true,
    ephemeral: true,
    text: "hello",
    attachments: [{ name: "notes.txt", mimetype: "text/plain", ...attachment }],
  }).then(waitFor);
  assert.equal(heldRegular.result?.status, "pending_approval");
  assert.equal(await routeFor("alice", heldRegularThread), null);
  const heldRegularId = heldRegular.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(heldRegularId);
  const replayedRegular = await post("alice", { approved: true }, `/api/approvals/${heldRegularId}`).then(waitFor);
  assert.equal(replayedRegular.request.ephemeral, true);
  assert.equal(isClaudeCodeModel(replayedRegular.request.model), false);
  const heldAfterDiscard = await post("alice", {
    threadRef: discardedBeforeSend,
    regularChat: true,
    text: "hello",
    attachments: [{ name: "notes.txt", mimetype: "text/plain", ...attachment }],
  }).then(waitFor);
  const heldAfterDiscardId = heldAfterDiscard.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(heldAfterDiscardId);
  const declinedAfterDiscard = await post("alice", { approved: false }, `/api/approvals/${heldAfterDiscardId}`).then(
    waitFor,
  );
  assert.equal(declinedAfterDiscard.request.ephemeral, undefined);
  assert.equal(await built.app.getApproval(heldAfterDiscardId, "alice"), null);
  const regularSession = await built.sessions.getByThread(discardedBeforeSend);
  assert.ok(regularSession);
  claimRuns = false;
  try {
    let pendingDeletionRun: string | undefined;
    const deleting = await built.app.deleteSession(testTenant, regularSession.id, "alice", async () => {
      const sent = await post("alice", {
        threadRef: discardedBeforeSend,
        regularChat: true,
        text: "sent during sign-off",
      });
      assert.equal(sent.status, 202);
      pendingDeletionRun = ((await sent.json()) as { runId: string }).runId;
      return true;
    });
    assert.equal(deleting, "in_flight");
    assert.ok(await built.sessions.getByThread(discardedBeforeSend));
    assert.ok(pendingDeletionRun);
    await built.runs.withdraw(pendingDeletionRun);
  } finally {
    claimRuns = true;
  }
  for (const source of ["browser", "connection"]) {
    const deletingThread = claimThread();
    const deletingSession = await built.sessions.getOrCreateByThread(
      deletingThread,
      "dm",
      personalScope("alice"),
      undefined,
      "web",
    );
    await built.sessions.addParticipant(deletingSession.id, "alice");
    const readTarget = Promise.withResolvers<void>();
    const releaseTarget = Promise.withResolvers<void>();
    const getSessionByThread = built.sessions.getByThread.bind(built.sessions);
    let firstLookup = true;
    const heldLookup = t.mock.method(built.sessions, "getByThread", async (threadRef: string) => {
      const session = await getSessionByThread(threadRef);
      if (threadRef === deletingThread && firstLookup) {
        firstLookup = false;
        readTarget.resolve();
        await releaseTarget.promise;
      }
      return session;
    });
    const result =
      source === "browser"
        ? post("alice", { threadRef: deletingThread, expectedChatRoute: "claude-code" }).then(async (response) => {
            assert.equal(response.status, 403);
            return (await response.json()) as { status: string; reason?: string };
          })
        : built.app.turn(
            {
              actor: { externalId: "alice" },
              surface: "connection",
              origin: { kind: "automation", fire: true },
              conversation: { kind: "dm", threadRef: deletingThread },
              text: "Connected a tool",
              async: true,
            },
            { tenant: testTenant },
          );
    try {
      await readTarget.promise;
      assert.equal(await built.app.deleteSession(testTenant, deletingSession.id, "alice", async () => true), "deleted");
    } finally {
      releaseTarget.resolve();
      heldLookup.mock.restore();
    }
    const admitted = await result;
    assert.equal(admitted.status, "refused");
    assert.match(admitted.reason ?? "", /conversation was deleted/);
    assert.equal(await built.runs.activeForThread(deletingThread), null);
  }

  const heldHistoryThread = claimThread();
  const heldHistoryStart = await post("alice", { threadRef: heldHistoryThread }).then(waitFor);
  assert.equal(heldHistoryStart.result?.status, "ok");
  await built.sessions.append(
    { sessionId: heldHistoryStart.result.sessionId! },
    { kind: "AgentMessage", text: "!security-screen-unavailable" },
  );
  const heldHistory = await post("alice", {
    threadRef: heldHistoryThread,
    text: "!security-risk",
  }).then(waitFor);
  const heldHistoryId = heldHistory.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(heldHistoryId);
  const blockedApproval = await post("alice", { approved: true }, `/api/approvals/${heldHistoryId}`).then(waitFor);
  assert.equal(blockedApproval.result?.status, "refused");
  assert.ok(await built.app.getApproval(heldHistoryId, "alice"));
  const dayMs = 86_400_000;
  const dayStart = Math.floor(Date.now() / dayMs) * dayMs;
  const scopeSpend = async (from = dayStart, to = dayStart + dayMs) =>
    (await built.sessions.spendReport!({ from, to })).rows
      .filter(({ scopeId, model }) => scopeId === personalScope("alice") && model === null)
      .reduce((sum, { costUsd }) => sum + costUsd, 0);
  if (built.decisions) {
    const by = { actorId: "alice" };
    await built.decisions.saveProvider(testTenant, { id: "gw", protocol: "chat-completions" }, by);
    const rule = {
      id: "cli-reply-check",
      hook: "turn_end",
      question: "Should the draft be revised?",
      options: {
        keep: { description: "Keep", action: "keep" },
        revise: { description: "Revise", action: "retry", message: "Revise the draft" },
      },
      model: { provider: "gw", model: "gpt-5" },
      mode: "enforce",
      onError: "keep",
    } as const;
    await built.decisions.saveRule(testTenant, rule, by);
    await built.config.setSoul(personalScope("alice"), "Answer precisely.");
    await writeFile(join(home, "expect-guidance"), "");
    try {
      const priorAuthChecks = (await readFile(authChecks, "utf8")).length;
      const knownModel = resolveModel(rule.model.model);
      assert.ok(knownModel && knownModel.cost.input > 0);
      const spendBeforeReply = await scopeSpend();
      const budget = built.budget;
      assert.ok(budget);
      const checkBudget = budget.check.bind(budget);
      const countedBudget = t.mock.method(budget, "check", checkBudget);
      subscriptionScreening = true;
      try {
        const checked = await post("alice", { threadRef: claimThread() }).then(waitFor);
        assert.equal(checked.result?.status, "ok");
        assert.equal(checked.result.reply, "revised reply from CLI");
        assert.equal(countedBudget.mock.callCount(), 3);
      } finally {
        countedBudget.mock.restore();
        subscriptionScreening = false;
      }
      const expectedCheckCost = (1_000 * knownModel.cost.input + 2 * knownModel.cost.output) / 1_000_000;
      const charge = (await scopeSpend()) - spendBeforeReply;
      assert.ok(Math.abs(charge - 2 * expectedCheckCost) < 1e-9, `expected priced reply checks, recorded ${charge}`);
      assert.equal((await readFile(authChecks, "utf8")).slice(priorAuthChecks), "check\n");
      subscriptionScreening = true;
      let budgetReads = 0;
      const failedBudget = t.mock.method(budget, "check", async (...args: Parameters<typeof checkBudget>) => {
        if (++budgetReads === 2) throw new Error("budget store unavailable under lock");
        return checkBudget(...args);
      });
      try {
        const beforeRefusal = checks;
        const refused = await post("alice", { threadRef: claimThread() }).then(waitFor);
        assert.equal(refused.result?.status, "refused");
        assert.match(refused.result?.reason ?? "", /could not verify the reply-check budget/);
        assert.equal(checks, beforeRefusal);
      } finally {
        failedBudget.mock.restore();
        subscriptionScreening = false;
      }
      checks = 0;
      const continueRule = {
        ...rule,
        options: {
          ...rule.options,
          revise: { description: "Continue", action: "prod", message: "Continue the draft" },
        },
      } as const;
      await built.decisions.saveRule(testTenant, continueRule, by);
      const continuedReply = await post("alice", { threadRef: claimThread() }).then(waitFor);
      assert.equal(continuedReply.result?.status, "ok");
      assert.equal(continuedReply.result.reply, "continued reply from CLI");
      await built.decisions.saveRule(testTenant, { ...rule, mode: "observe" }, by);
      for (const large of [false, true]) {
        const longReply = join(home, "long-reply");
        if (large) await writeFile(longReply, "");
        const observing = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        holdMeteredObservation = () => {
          observing.resolve();
          return release.promise;
        };
        subscriptionScreening = true;
        const priorSpend = await scopeSpend();
        const observationResponse = await post("alice", { threadRef: claimThread() });
        const { runId: observingRunId } = (await observationResponse.clone().json()) as { runId: string };
        const observationRun = waitFor(observationResponse);
        try {
          await observing.promise;
          const claimProbe = createPgPool(config.databaseUrl!);
          try {
            const [slot] = await claimProbe
              .forTenant(testTenant)
              .q("SELECT qm_claude_code_slot_available($1, true) AS available", [testTenant.id]);
            assert.equal(slot?.available, true);
          } finally {
            await claimProbe.close();
          }
          const visible = await built.app.getRun(observingRunId, "alice");
          if (large) {
            assert.ok((visible?.partialStartOffset ?? 0) > 0);
            assert.equal(visible?.replyComplete, undefined);
          } else {
            assert.equal(visible?.partial, "reply from CLI");
            assert.equal(visible?.replyComplete, true);
          }
          assert.equal(await Promise.race([observationRun.then(() => true), delay(250).then(() => false)]), false);
        } finally {
          release.resolve();
          holdMeteredObservation = undefined;
          if (large) await unlink(longReply);
        }
        const observed = await observationRun;
        assert.equal(observed.result?.status, "ok");
        if (large) assert.equal(observed.result?.reply?.length, 201_000);
        assert.ok((await scopeSpend()) > priorSpend);
      }
      await built.decisions.saveRule(testTenant, continueRule, by);
    } finally {
      subscriptionScreening = false;
      await unlink(join(home, "expect-guidance"));
    }
  }
  const spendBeforeScreen = await scopeSpend();
  if (built.decisions) {
    assert.ok(spendBeforeScreen > 0);
    assert.ok(
      (await built.sessions.spendReport!({ from: dayStart, to: dayStart + dayMs })).rows.some(
        ({ model, output }) => model === null && output > 0,
      ),
    );
  }
  const hiddenScopeThread = claimThread();
  const hiddenChargeStart = Date.now();
  const hiddenScopeTurn = await post("alice", {
    threadRef: hiddenScopeThread,
    text: "!scope-spend-screen",
    ephemeral: true,
  }).then(waitFor);
  assert.equal(hiddenScopeTurn.result?.status, "ok", JSON.stringify(hiddenScopeTurn.result));
  const spendAfterScreen = await scopeSpend();
  assert.ok(spendAfterScreen > spendBeforeScreen);
  assert.ok(Math.abs((await scopeSpend(dayStart, hiddenChargeStart)) - spendBeforeScreen) < 1e-9);
  assert.ok((await scopeSpend(hiddenChargeStart, Date.now() + 1)) > 0);
  assert.deepEqual(await built.app.deleteEphemeralSession(testTenant, hiddenScopeThread, "alice"), { deleted: true });
  assert.equal(await scopeSpend(), spendAfterScreen);
  const heldBeforeScopeCap = await post("alice", { threadRef: claimThread(), text: "!security-risk" }).then(waitFor);
  const approvalAtScopeCap = heldBeforeScopeCap.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(approvalAtScopeCap);
  const spendAtCap = await scopeSpend();
  await built.config.setSpendLimit(personalScope("alice"), { dailyUsd: spendAtCap });
  try {
    const callsBeforeScopeCap = screeningCalls;
    const refusedScreen = await post("alice", { threadRef: claimThread() }).then(waitFor);
    assert.equal(refusedScreen.result?.refusalKind, "claude_code_unsent");
    assert.equal(screeningCalls, callsBeforeScopeCap);
    subscriptionScreening = true;
    const screenedWithSubscription = await post("alice", {
      threadRef: claimThread(),
      text: "!scope-spend-screen",
    }).then(waitFor);
    assert.ok(screeningCalls > callsBeforeScopeCap);
    assert.equal(
      screenedWithSubscription.result?.status,
      built.decisions ? "refused" : "ok",
      JSON.stringify(screenedWithSubscription.result),
    );
    assert.equal(await scopeSpend(), spendAtCap);
    subscriptionScreening = false;
    if (built.decisions) {
      const decisionsBeforeScopeCap = checks;
      const refusedCheck = await post("alice", { approved: true }, `/api/approvals/${approvalAtScopeCap}`).then(
        waitFor,
      );
      assert.match(refusedCheck.result?.reason ?? "", /reply check.*scope has reached its spend cap/i);
      assert.equal(checks, decisionsBeforeScopeCap);
      assert.ok(await built.app.getApproval(approvalAtScopeCap, "alice"));
    }
  } finally {
    subscriptionScreening = false;
    await built.config.setSpendLimit(personalScope("alice"), null);
  }
  const failedCapRead = t.mock.method(built.config, "getSpendLimitDurable", async () => {
    throw new Error("scope spend settings unavailable");
  });
  try {
    const screenCallsBefore = screeningCalls;
    const unscreened = await post("alice", { threadRef: claimThread() }).then(waitFor);
    assert.equal(unscreened.result?.refusalKind, "claude_code_unsent");
    assert.equal(screeningCalls, screenCallsBefore);
    if (built.decisions) {
      const checksBefore = checks;
      const refusedCheck = await post("alice", { approved: true }, `/api/approvals/${approvalAtScopeCap}`).then(
        waitFor,
      );
      assert.match(refusedCheck.result?.reason ?? "", /could not verify the scope spend cap/i);
      assert.equal(checks, checksBefore);
    }
  } finally {
    failedCapRead.mock.restore();
  }
  const blockedSetup = Promise.withResolvers<"auto">();
  const posture = t.mock.method(built.config, "getSecurityPostureDurable", () => blockedSetup.promise);
  try {
    const request = await post("alice", { threadRef: claimThread() }).then(waitFor);
    assert.equal(request.result?.status, "refused");
    assert.match(request.result.reason ?? "", /turn's time limit/);
    assert.equal(request.result.refusalKind, "claude_code_unsent");
    assert.ok(posture.mock.callCount());
  } finally {
    blockedSetup.resolve("auto");
    posture.mock.restore();
  }
  const participantSetupThread = claimThread();
  const participantSetupSession = await built.sessions.getOrCreateByThread(
    participantSetupThread,
    "dm",
    personalScope("alice"),
    undefined,
    "web",
  );
  const releaseParticipant = Promise.withResolvers<void>();
  const addParticipant = built.sessions.addParticipant.bind(built.sessions);
  const blockedParticipant = t.mock.method(
    built.sessions,
    "addParticipant",
    (id: string, ...args: [string, string?]) =>
      id === participantSetupSession.id ? releaseParticipant.promise : addParticipant(id, ...args),
  );
  try {
    const expired = await post("alice", { threadRef: participantSetupThread }).then(waitFor);
    assert.equal(expired.result?.status, "refused");
    assert.match(expired.result?.reason ?? "", /turn's time limit/);
    assert.equal(expired.result?.refusalKind, "claude_code_unsent");
    assert.ok(blockedParticipant.mock.callCount());
  } finally {
    releaseParticipant.resolve();
    blockedParticipant.mock.restore();
  }

  assert.ok(built.budget);
  const heldWithoutHistory = await post("alice", { threadRef: claimThread(), text: "!security-risk" }).then(waitFor);
  const approvalWithoutHistory = heldWithoutHistory.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(approvalWithoutHistory);
  const heldWithReplyCheck = await post("alice", { threadRef: claimThread(), text: "!security-risk" }).then(waitFor);
  const approvalWithReplyCheck = heldWithReplyCheck.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(approvalWithReplyCheck);
  const beforeRetry = screeningCalls;
  const budgetRetry = await post("alice", { threadRef: claimThread(), text: "!metered-budget-retry" }).then(waitFor);
  assert.equal(budgetRetry.result?.refusalKind, "claude_code_unsent");
  assert.equal(screeningCalls, beforeRetry + 1);
  const meteredOverBudget = await post("alice", { threadRef: claimThread(), regularChat: true }).then(waitFor);
  assert.match(meteredOverBudget.result?.reason ?? "", /budget exceeded/);
  const meteredDraft = await built.app.queuedRunRecovery(testTenant, meteredOverBudget.sessionId, "alice", [
    meteredOverBudget.id,
  ]);
  assert.equal(meteredDraft.drafts[0]?.text, "hello");
  const fallback = await built.runs.enqueue({
    sessionId: sharedThread,
    request: {
      ...sharedBrowserTurn.request,
      model: undefined,
      claudeCodeFallbackModel: null,
      text: "unsent fallback text",
      displayText: undefined,
    },
  });
  const refusedFallback = await built.runs.waitFor(fallback.run.id, 20_000);
  assert.equal(refusedFallback.result?.refusalKind, "claude_code_unsent");
  const fallbackDraft = await built.app.queuedRunRecovery(testTenant, sharedThread, "alice", [fallback.run.id]);
  assert.equal(fallbackDraft.drafts[0]?.text, "unsent fallback text");
  const callsBeforeBudgetCheck = screeningCalls;
  const meteredScreenOverBudget = await post("alice", { threadRef: claimThread() }).then(waitFor);
  assert.match(meteredScreenOverBudget.result?.reason ?? "", /could not screen/i);
  assert.equal(meteredScreenOverBudget.result?.refusalKind, "claude_code_unsent");
  if (built.decisions) {
    const decisionsBeforeBudgetCheck = checks;
    const refusedReplyCheck = await post("alice", { approved: true }, `/api/approvals/${approvalWithReplyCheck}`).then(
      waitFor,
    );
    assert.equal(refusedReplyCheck.result?.status, "refused");
    assert.match(refusedReplyCheck.result?.reason ?? "", /reply check.*budget is exhausted/i);
    assert.equal(checks, decisionsBeforeBudgetCheck);
    assert.ok(await built.app.getApproval(approvalWithReplyCheck, "alice"));
    const [rule] = await built.decisions.rules(testTenant, "turn_end");
    assert.ok(rule);
    await built.decisions.saveRule(testTenant, { ...rule, mode: "observe" }, { actorId: "alice" });
  }
  const approvedWithoutScreening = await post(
    "alice",
    { approved: true },
    `/api/approvals/${approvalWithoutHistory}`,
  ).then(waitFor);
  assert.equal(approvedWithoutScreening.result?.status, "ok");
  assert.equal(screeningCalls, callsBeforeBudgetCheck);
  await built.config.setSecurityPosture(scopeId("org", orgId()), "dangerous");
  const callsBeforeObservation = screeningCalls;
  const subscription = await post("alice", { threadRef: claimThread() }).then(waitFor);
  assert.equal(subscription.result?.status, "ok");
  assert.equal(screeningCalls, callsBeforeObservation);
  assert.ok(subscription.result?.sessionId);
  await built.sessions.append(
    { sessionId: subscription.result.sessionId },
    { kind: "AgentMessage", text: "界".repeat(200_000) },
  );
  const contextLimited = await post("alice", { threadRef: subscription.request.conversation.threadRef }).then(waitFor);
  assert.equal(contextLimited.result?.status, "ok");
  assert.match(contextLimited.result?.reply ?? "", /omitted some earlier messages to fit Claude Code’s context limit/);
  const compactHistory = await post("alice", { threadRef: claimThread() }).then(waitFor);
  assert.ok(compactHistory.result?.sessionId);
  await built.sessions.append(
    { sessionId: compactHistory.result.sessionId },
    { kind: "AgentMessage", text: " ".repeat(1_060_000) },
  );
  const completeHistory = await post("alice", { threadRef: compactHistory.request.conversation.threadRef }).then(
    waitFor,
  );
  assert.equal(completeHistory.result?.status, "ok");
  assert.doesNotMatch(completeHistory.result.reply ?? "", /omitted some earlier messages/);
  assert.equal((await readFile(join(home, "message-counts"), "utf8")).trimEnd().split("\n").at(-1), "4");
  const brokerMarker = join(home, "expect-broker-stdin");
  const priorBroker = process.env.CLAUDE_CODE_BROKER_STDIN;
  await writeFile(brokerMarker, "");
  process.env.CLAUDE_CODE_BROKER_STDIN = "true";
  try {
    const trimmed = await post("alice", { threadRef: compactHistory.request.conversation.threadRef }).then(waitFor);
    assert.equal(trimmed.result?.status, "ok");
    assert.match(trimmed.result?.reply ?? "", /omitted some earlier messages to fit the Claude Code stdin limit/);
  } finally {
    if (priorBroker === undefined) delete process.env.CLAUDE_CODE_BROKER_STDIN;
    else process.env.CLAUDE_CODE_BROKER_STDIN = priorBroker;
    await unlink(brokerMarker);
  }

  if (built.decisions) {
    const by = { actorId: "alice" };
    const [rule] = await built.decisions.rules(testTenant, "turn_end");
    assert.ok(rule);
    await built.decisions.saveProvider(
      testTenant,
      {
        id: "external",
        protocol: "chat-completions",
        baseUrl: "https://decision.test/v1",
        credential: "decision-test-key",
      },
      by,
    );
    const externalRule = { ...rule, id: "external-reply-check", model: { ...rule.model, provider: "external" } };
    await built.decisions.saveRule(testTenant, { ...externalRule, mode: "observe" }, by);
    const beforeObserve = decisionProviders.length;
    const observation = await post("alice", { threadRef: claimThread() }).then(waitFor);
    assert.equal(observation.result?.status, "ok");
    for (let i = 0; i < 50 && decisionProviders.length === beforeObserve; i++) await delay(20);
    assert.deepEqual(decisionProviders.slice(beforeObserve), ["external"]);
    await built.decisions.saveRule(testTenant, { ...externalRule, mode: "enforce" }, by);
    const before = decisionProviders.length;
    const budgetUnavailable = t.mock.method(built.budget, "check", async () => {
      throw new Error("optional reply check budget unavailable");
    });
    try {
      const externalCheck = await post("alice", { threadRef: claimThread() }).then(waitFor);
      assert.equal(externalCheck.result?.status, "ok");
      for (let i = 0; i < 50 && !budgetUnavailable.mock.callCount(); i++) await delay(20);
      assert.ok(budgetUnavailable.mock.callCount());
      assert.deepEqual(decisionProviders.slice(before), ["external"]);
    } finally {
      budgetUnavailable.mock.restore();
    }
  }
  const delayedHidden = claimThread();
  await reserveHidden("alice", delayedHidden);
  const discardUnstarted = (threadRef: string) =>
    fetch(`${url}/api/ephemeral?threadRef=${encodeURIComponent(threadRef)}`, {
      method: "DELETE",
      headers: { origin: browserSessionDeps.portalUrl, cookie: browserSessionCookie("alice") },
    });
  assert.equal((await discardUnstarted(delayedHidden)).status, 200);
  for (let i = 0; i < 105; i++) assert.equal((await discardUnstarted(claimThread())).status, 200);
  const delayed = await post("alice", { threadRef: delayedHidden, ephemeral: true });
  assert.equal(delayed.status, 403);
  assert.match(await delayed.text(), /Hidden Chat was discarded/);
  assert.equal(await built.runs.activeForThread(delayedHidden), null);
  const unrelated = await post("alice", { threadRef: claimThread(), ephemeral: true }).then(waitFor);
  assert.equal(unrelated.result?.status, "ok");
  const legacyHidden = await rawPost("alice", { threadRef: claimThread(), ephemeral: true }).then(waitFor);
  assert.equal(legacyHidden.result?.status, "ok");
});

test("Claude Code budgets the JSON envelope and drops history when it cannot fit", async () => {
  const text = "current";
  const current = JSON.stringify([{ role: "user", text }]);
  const older = [{ role: "assistant" as const, text: String.fromCharCode(34).repeat(100) }];
  assert.equal(await claudeCodePrompt(older, text, countTokens(current)), current);
  assert.equal(await claudeCodePrompt([], text, countTokens(current) - 1), null);
});

test("Claude Code trims whole messages to the UTF-8 transport limit", async () => {
  const limit = 512 * 1024;
  const empty = JSON.stringify([{ role: "user", text: "" }]);
  const text = "é".repeat(Math.floor((limit - Buffer.byteLength(empty)) / 2));
  const prompt = await claudeCodePrompt([{ role: "assistant", text: "old reply" }], text, Infinity);
  assert.equal(prompt, JSON.stringify([{ role: "user", text }]));
  assert.ok(Buffer.byteLength(prompt!) <= limit);
  assert.equal(await claudeCodePrompt([], text + "é", Infinity), null);
});

test("Claude Code screening bounds transcript reads before tokenization", async () => {
  let reads = 0;
  async function* entries() {
    reads++;
    yield { role: "assistant" as const, text: "recent" };
    reads++;
    yield { role: "assistant" as const, text: "older ".repeat(100) };
    reads++;
    yield { role: "assistant" as const, text: "unread" };
  }
  const prompt = await claudeCodePrompt(entries(), "follow up", Infinity, undefined, 250);
  assert.equal(reads, 2);
  assert.deepEqual(JSON.parse(prompt!), [
    { role: "assistant", text: "recent" },
    { role: "user", text: "follow up" },
  ]);
  const text = "long ".repeat(100);
  const currentOnly = await claudeCodePrompt(entries(), text, Infinity, undefined, 250);
  assert.equal(reads, 3);
  assert.deepEqual(JSON.parse(currentOnly!), [{ role: "user", text }]);
});

test("Claude Code reply revisions drop older history before dropping the required context", async () => {
  const messages = [
    { role: "assistant" as const, text: "recent" },
    { role: "user" as const, text: "older ".repeat(100) },
  ];
  const prepared = await claudeCodePrompt(messages, "current", Infinity);
  assert.ok(prepared);
  const revised = claudeCodeRevisionPrompt(
    prepared,
    "draft",
    { action: "retry", reason: "test", message: "Revise the wording." },
    100,
  );
  assert.ok(revised);
  assert.deepEqual(
    (JSON.parse(revised) as Array<{ text: string }>).map(({ text }) => text),
    [
      "recent",
      "current",
      "draft",
      "QM's reply check requested a revision. Revise the wording. Write the full reply again.",
    ],
  );
});

test("Claude Code rejects prompts within the token budget that exceed the broker limit", async () => {
  const text = "hello world ".repeat(45_000);
  const expected = JSON.stringify([{ role: "user", text }]);
  assert.ok(Buffer.byteLength(expected) > 512 * 1024);
  assert.ok(countTokens(expected) < 120_000);
  assert.equal(await claudeCodePrompt([], text, 120_000), null);
  assert.equal(await claudeCodePrompt([], text, 120_000, undefined, undefined, undefined, Infinity), expected);
});

test("Claude Code counts dense text after a low-token prompt prefix", async () => {
  const text = " ".repeat(64_000) + "界".repeat(160_000);
  const required = JSON.stringify([{ role: "user", text }]);
  assert.ok(countTokens(required) < 120_000);
  assert.equal(await claudeCodePrompt([], text, 120_000, undefined, undefined, undefined, Infinity), null);
  assert.equal(
    claudeCodeRevisionPrompt(
      required,
      "A draft",
      { action: "retry", reason: "Test", message: "Revise." },
      120_000,
      undefined,
      Infinity,
    ),
    null,
  );
});

test("Claude Code rejects a success result if the CLI closed stdin before receiving the prompt", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qm-claude-write-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "claude");
  await writeFile(
    bin,
    `#!${process.execPath}
import { closeSync } from "node:fs";
closeSync(0);
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "incomplete" }));
`,
    { mode: 0o700 },
  );
  await assert.rejects(
    runClaudeCode(
      { bin, home, owner: "alice", tenant: TEST_TENANT, path: process.env.PATH ?? "" },
      "x".repeat(1_000_000),
      {
        signal: AbortSignal.timeout(5_000),
        authChecked: true,
        dispatch: (start) => start(),
      },
    ),
    /could not receive the request/,
  );
});

test("screening can continue through all chunks after a strict verdict", async () => {
  const checked: string[] = [];
  const verdict = await screenChunks(
    ["flagged", "later"],
    async (chunk) => {
      checked.push(chunk);
      return { decision: chunk === "flagged" ? "strict" : "auto" };
    },
    { stopOnStrict: false },
  );
  assert.equal(verdict.decision, "strict");
  assert.deepEqual(checked, ["flagged", "later"]);
});

test(
  "a CLI working-directory cleanup failure preserves its reply",
  { skip: process.platform === "win32" || process.geteuid?.() === 0 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "qm-claude-cleanup-test-"));
    const cwdFile = join(home, "cwd");
    const bin = join(home, "claude");
    t.after(async () => {
      const cwd = await readFile(cwdFile, "utf8").catch(() => null);
      if (cwd) {
        await chmod(join(cwd, "locked"), 0o700);
        await rm(cwd, { recursive: true, force: true });
      }
      await rm(home, { recursive: true, force: true });
    });
    await writeFile(
      bin,
      `#!${process.execPath}
    import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(cwdFile)}, process.cwd());
    mkdirSync("locked");
    writeFileSync("locked/file", "fixture");
    chmodSync("locked", 0);
    console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"reply survives cleanup"}));
  `,
      { mode: 0o700 },
    );
    const warning = t.mock.method(console, "warn");
    const reply = await runClaudeCode(
      { bin, home, path: process.env.PATH, owner: "alice", tenant: TEST_TENANT },
      "test",
      { authChecked: true, signal: new AbortController().signal, dispatch: async (launch) => launch() },
    );
    assert.equal(reply, "reply survives cleanup");
    assert.ok(
      warning.mock.calls.some(
        ({ arguments: [message] }) =>
          typeof message === "string" && message.includes("could not remove the temporary working directory"),
      ),
    );
  },
);

test("structured CLI errors are bounded and redacted whether the process exits zero or nonzero", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qm-claude-diagnostic-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "claude");
  const warning = t.mock.method(console, "warn");
  for (const code of [0, 1]) {
    await writeFile(
      bin,
      `#!${process.execPath}
console.log(JSON.stringify({
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  errors: ["wrapper nonpublic-value failed"],
}));
process.exitCode = ${code};
`,
      { mode: 0o700 },
    );
    await assert.rejects(
      runClaudeCode({ bin, home, path: process.env.PATH, owner: "alice", tenant: TEST_TENANT }, "test", {
        authChecked: true,
        signal: new AbortController().signal,
        dispatch: async (launch) => launch(),
      }),
      /did not (complete|return a reply)/,
    );
    const diagnostic = JSON.stringify(warning.mock.calls.at(-1)?.arguments[1]);
    assert.match(diagnostic, /"resultSubtype":"error_during_execution"/);
    assert.match(diagnostic, /wrapper \[redacted\] failed/);
    assert.doesNotMatch(diagnostic, /nonpublic-value/);
  }
});

test(
  "Claude Code exits when its worker dies without running cleanup",
  { skip: process.platform !== "linux" },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "qm-claude-worker-test-"));
    const pidFile = join(home, "pid");
    const guidePathFile = join(home, "guide-path");
    const bin = join(home, "claude");
    await writeFile(
      bin,
      `#!${process.execPath}
      import { writeFileSync } from "node:fs";
      const index = process.argv.indexOf("--append-system-prompt-file");
      writeFileSync(${JSON.stringify(guidePathFile)}, process.argv[index + 1]);
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
    `,
      { mode: 0o700 },
    );
    const moduleUrl = new URL("../src/model/claude-code-cli.ts", import.meta.url).href;
    const worker = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { runClaudeCode } from ${JSON.stringify(moduleUrl)};
    await runClaudeCode(${JSON.stringify({ bin, home, path: process.env.PATH, owner: "alice", tenant: TEST_TENANT })}, "test", {
      signal: new AbortController().signal,
      dispatch: async (launch) => launch(),
      authChecked: true,
      guidance: "private standing guidance",
    });`,
      ],
      { stdio: "ignore" },
    );
    const workerClosed = once(worker, "close");
    let cliPid: number | undefined;
    t.after(async () => {
      worker.kill("SIGKILL");
      if (cliPid) {
        try {
          process.kill(cliPid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      await rm(home, { recursive: true, force: true });
    });
    for (let attempt = 0; attempt < 100 && !cliPid; attempt++) {
      cliPid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (!cliPid) await delay(20);
    }
    assert.ok(cliPid, "the official command fixture must start before killing the worker");
    const guide = await readFile(guidePathFile, "utf8");
    assert.equal(await readFile(guide, "utf8"), "private standing guidance");
    worker.kill("SIGKILL");
    await workerClosed;
    for (let attempt = 0; attempt < 100; attempt++) {
      const stat = await readFile(`/proc/${cliPid}/stat`, "utf8").catch(() => null);
      if (!stat || stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")) {
        await assert.rejects(readFile(guide), { code: "ENOENT" });
        await assert.rejects(access(dirname(guide)), { code: "ENOENT" });
        return;
      }
      await delay(20);
    }
    assert.fail("Claude Code continued running after its worker was killed");
  },
);

test("fail-closed chunk screening stops when a later batch is unavailable", async () => {
  const checked: string[] = [];
  await screenChunks(
    ["strict", "unavailable", "never sent"],
    async (chunk) => {
      checked.push(chunk);
      return chunk === "strict" ? { decision: "strict" } : undefined;
    },
    { stopOnStrict: false, stopOnUnavailable: true },
  );
  assert.deepEqual(checked, ["strict", "unavailable"]);
});

test("history screening rechecks the same payload after a policy change", async () => {
  let calls = 0;
  const messages = ["first", "blocked", "last"];
  const classify = async (batch: readonly string[]) => {
    calls++;
    return batch.includes("blocked") ? ("flagged" as const) : ("clean" as const);
  };
  const first = await screenClaudeCodeHistory(messages, classify);
  assert.deepEqual(first.allowed, ["first", "last"]);
  assert.ok(calls > 1);
  const rechecked = await screenClaudeCodeHistory(messages, async () => "flagged");
  assert.deepEqual(rechecked.allowed, []);
});

test("history screening never reconstructs a flagged combination from individually clean messages", async () => {
  const messages = ["first", "second"];
  const classify = async (batch: readonly string[]) => (batch.length > 1 ? ("flagged" as const) : ("clean" as const));
  for (let i = 0; i < 2; i++) {
    const result = await screenClaudeCodeHistory(messages, classify);
    assert.equal(result.allowed.length, 1);
  }
});

test("history screening evaluates combinations across the former batch boundary", async () => {
  const messages = ["first", ...Array.from({ length: 16 }, (_, i) => String(i)), "last"];
  const result = await screenClaudeCodeHistory(messages, async (batch) =>
    batch.includes("first") && batch.includes("last") ? "flagged" : "clean",
  );
  assert.ok(result.allowed.length > 0);
  assert.ok(!(result.allowed.includes("first") && result.allowed.includes("last")));
});

test("history screening sees chronological order and repeated messages", async () => {
  const message = (text: string) => ({ role: "assistant" as const, text });
  const history = [message("new"), message("old"), message("old")];
  const result = await claudeCodePrompt(history, "current", 1000, async (batch) => {
    assert.deepEqual(
      batch.map((text) => JSON.parse(text).text),
      ["old", "old", "new"],
    );
    return batch;
  });
  assert.deepEqual(
    JSON.parse(result!).map((item: { text: string }) => item.text),
    ["old", "old", "new", "current"],
  );
});

test("history screening keeps the newest complete messages within the screener limit", async () => {
  const result = await screenClaudeCodeHistory(
    ["an older message", "newer", "newest"],
    async (batch) => {
      assert.equal(batch.join("\n").length, 12);
      return "clean";
    },
    12,
  );
  assert.deepEqual(result.allowed, ["newer", "newest"]);
});

test("history screening can isolate clean text beyond the first six splits", async () => {
  const messages = Array.from({ length: 20 }, (_, index) => String(index));
  const result = await screenClaudeCodeHistory(messages, async (batch) =>
    batch.length === 1 && batch[0] === "0" ? "clean" : "flagged",
  );
  assert.deepEqual(result.allowed, ["0"]);
  assert.equal(result.unavailable, false);
});

test("canceling an observed history check prevents a delayed classifier dispatch", async () => {
  const controller = new AbortController();
  const resolving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  let dispatches = 0;
  const classify = createSecurityClassifier({
    agent: {
      screenSecurity: async () => ({ decision: "auto" }),
      async prepareSecurityScreen() {
        resolving.resolve();
        await release.promise;
        prepared.resolve();
        return {
          metered: true,
          async classify() {
            dispatches++;
            return { decision: "auto" };
          },
        };
      },
    },
    auditLog: { record() {} },
    securityScreenTimeoutMs: 1_000,
  } as unknown as OrchestratorDeps);
  const result = classify(testTenant, "private history", "alice", personalScope("alice"), undefined, {
    mode: "observe",
    chargeMeteredScreening: true,
    awaitObservation: true,
    signal: controller.signal,
  });
  await resolving.promise;
  try {
    assert.equal(await Promise.race([result.then(() => true), delay(20).then(() => false)]), false);
  } finally {
    controller.abort();
    release.resolve();
  }
  await Promise.all([result, prepared.promise]);
  assert.equal(dispatches, 0);
});

test("a failed metered screen keeps its lock through the reported charge", async () => {
  const chargeStarted = Promise.withResolvers<void>();
  const charge = Promise.withResolvers<void>();
  let charged = false;
  let calls = 0;
  let released = false;
  const classify = createSecurityClassifier({
    agent: {
      async screenSecurity({ recordModelCall }: ScreenSecurityInput) {
        calls++;
        recordModelCall({ model: "test", inputTokens: 10, outputTokens: 4, costUsd: 0.02, entryCount: 1 });
        throw new Error("stream interrupted after dispatch");
      },
    },
    auditLog: { record() {} },
    securityScreenTimeoutMs: 1_000,
  } as unknown as OrchestratorDeps);
  const result = classify(testTenant, "input", "alice", personalScope("alice"), undefined, {
    mode: "enforce",
    chargeMeteredScreening: true,
    meteredSpendBlock: async () => (charged ? "cap reached" : undefined),
    recordMeteredScopeSpend: async (input, cost, output) => {
      assert.deepEqual([input, cost, output], [10, 0.02, 4]);
      chargeStarted.resolve();
      await charge.promise;
      charged = true;
    },
    serialMeteredCheck: async (check) => {
      try {
        return await check();
      } finally {
        released = true;
      }
    },
  });
  try {
    await chargeStarted.promise;
    await delay(20);
    assert.equal(released, false);
  } finally {
    charge.resolve();
  }
  await result;
  assert.equal(released, true);
  assert.equal(calls, 1);
});

test("metered history screening waits for the newest batch before it checks older messages", async () => {
  const checked: string[][] = [];
  let checking = 0;
  const screened = await screenClaudeCodeHistory(
    ["older", "newer"],
    async (messages) => {
      checking++;
      assert.equal(checking, 1);
      checked.push([...messages]);
      await delay(1);
      checking--;
      return messages.length > 1 ? "flagged" : "clean";
    },
    Infinity,
    true,
    false,
  );
  assert.deepEqual(checked, [["older", "newer"], ["newer"], ["older"]]);
  assert.deepEqual(screened.allowed, ["newer"]);
});

test("the history screener can review older context while newer context is waiting", { timeout: 2_000 }, async () => {
  const olderStarted = Promise.withResolvers<void>();
  const result = await screenClaudeCodeHistory(["older", "newer"], async (batch) => {
    if (batch.length > 1) return "flagged";
    if (batch[0] === "newer") {
      await olderStarted.promise;
      return "clean";
    }
    olderStarted.resolve();
    return "flagged";
  });
  assert.deepEqual(result.allowed, ["newer"]);
});

test("a split deadline keeps the newest independently cleared history", async () => {
  const result = await screenClaudeCodeHistory(["unreviewed older text", "cleared recent text"], async (batch) => {
    if (batch.length > 1) return "flagged";
    return batch[0] === "cleared recent text" ? "clean" : "deferred";
  });
  assert.deepEqual(result, { allowed: ["cleared recent text"], unavailable: false, deferred: true });
});

test("enforced history keeps only complete newest messages that fit one screen with the current prompt", () => {
  const history = Array.from({ length: 80 }, (_, index) => `message ${index} ${"\\".repeat(15)}`);
  const current = JSON.stringify({ role: "user", text: "latest message" });
  const limit = 1600;
  const window = claudeCodeHistoryWindow(history, current, limit);
  assert.ok(window.length > 0 && window.length < history.length);
  assert.deepEqual(window, history.slice(-window.length));
  const payload = claudeCodeHistoryPayload(window, current);
  assert.ok(payload.length <= limit);
  assert.ok(claudeCodeHistoryPayload(history.slice(-window.length - 1), current).length > limit);
  assert.deepEqual(claudeCodeHistoryWindow(history, "x".repeat(limit), limit), []);
});

test("the owner can continue their default Claude Code chat after linking a primary identity", (t) => {
  installPrincipalLinks({
    canonical: (id) => (id === "alice-old" ? "alice" : id),
    aliases: (id) => (id === "alice" ? ["alice-old"] : []),
    userId: () => undefined,
    claim: () => {},
  });
  t.after(() => installPrincipalLinks(null));
  const input = {
    surface: "web",
    clientSurface: "browser",
    origin: { kind: "human" },
    conversation: { kind: "dm", threadRef: "web:alice-old:default" },
  } as const;
  assert.equal(allowsClaudeCode("alice-old", "alice", personalScope("alice"), input), true);
  assert.equal(
    allowsClaudeCode("alice-old", "alice", personalScope("alice"), {
      ...input,
      conversation: { kind: "dm", threadRef: "web:bob:default" },
    }),
    false,
  );
});
