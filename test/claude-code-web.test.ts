import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "../src/api/server.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";

test("the authenticated owner’s browser DM uses Claude Code and refuses without a profile", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qm-claude-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "claude");
  await writeFile(
    bin,
    `#!${process.execPath}
import assert from "node:assert/strict";
import { readdirSync, existsSync, readFileSync } from "node:fs";
assert.equal(process.env.HOME, ${JSON.stringify(home)});
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
assert.deepEqual(readdirSync(process.cwd()), []);
const args = process.argv.slice(2);
if (args[0] === "auth") {
  const loggedIn = !existsSync(process.env.HOME + "/signed-out");
  const authMethod = readFileSync(process.env.HOME + "/auth-method", "utf8");
  console.log(JSON.stringify({ loggedIn, authMethod, apiProvider: "firstParty" }));
  process.exit(loggedIn ? 0 : 1);
}
assert.equal(args[args.indexOf("--tools") + 1], "");
assert.equal(args[args.indexOf("--setting-sources") + 1], "");
assert.ok(args.includes("--strict-mcp-config"));
assert.ok(args.includes("--disable-slash-commands"));
assert.ok(args.includes("--no-session-persistence"));
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
assert.ok(["hello", "!security-risk"].includes(JSON.parse(stdin).at(-1).text));
console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"reply from CLI"}));
`,
  );
  await chmod(bin, 0o700);
  const authMethod = join(home, "auth-method");
  await writeFile(authMethod, "claude.ai");
  const env = { CLAUDE_CODE_BIN: bin, CLAUDE_CODE_HOME: home, CLAUDE_CODE_OWNER: "alice" };
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
  }
  const built = buildApp(testConfig({ signingSecret: "claude-code-web-signing-secret-0123456" }));
  built.runtime.start();
  const server = createServer(built.app, { ...built, ...browserSessionDeps });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (user: string, body = {}, path = "/api/turn") =>
    fetch(`${url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: browserSessionDeps.portalUrl,
        cookie: browserSessionCookie(user),
      },
      body: JSON.stringify({ text: "hello", ...body }),
    });
  assert.equal((await post("bob", { model: "claude-code" })).status, 403);
  assert.equal((await post("alice", { model: "claude-code", scopeId: "channel:shared" })).status, 403);
  const waitFor = async (response: Response) => {
    assert.equal(response.status, 202, await response.clone().text());
    return built.runs.waitFor(((await response.json()) as { runId: string }).runId, 20_000);
  };
  const send = (text = "hello") => post("alice", { text }).then(waitFor);
  assert.equal((await fetch(`${url}/readyz`)).status, 200);
  await writeFile(authMethod, "api_key");
  assert.equal((await fetch(`${url}/readyz`)).status, 503);
  await writeFile(authMethod, "oauth_token");
  assert.equal((await fetch(`${url}/readyz`)).status, 200);
  const finished = await send();
  assert.equal(
    finished.result?.status === "ok" ? finished.result.reply : undefined,
    "reply from CLI",
    JSON.stringify(finished.result),
  );
  const held = await send("!security-risk");
  assert.equal(held.result?.status, "pending_approval");
  const approvalId = held.result?.pendingApprovals?.[0]?.requestId;
  assert.ok(approvalId);
  const approved = await post("alice", { approved: true }, `/api/approvals/${approvalId}`).then(waitFor);
  assert.equal(approved.result?.status === "ok" ? approved.result.reply : undefined, "reply from CLI");
  const unavailable = await send("!security-screen-unavailable");
  assert.equal(unavailable.result?.status, "refused");
  assert.match(unavailable.result.reason ?? "", /could not screen/);
  await writeFile(join(home, "signed-out"), "");
  assert.equal((await fetch(`${url}/readyz`)).status, 503);
  const refused = await send();
  assert.match(
    refused.result && "reason" in refused.result ? (refused.result.reason ?? "") : "",
    /Sign in to Claude Code/,
  );
  assert.ok(built.modelCalls.length > 0);
  assert.ok(built.modelCalls.every(({ model }) => model === "mock-security"));
});
