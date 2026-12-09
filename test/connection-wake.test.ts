import { test } from "node:test";
import assert from "node:assert/strict";
import { createConnectionWake } from "../src/connectors/connection-wake.ts";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { personalScope, type Session, type TurnRequest } from "../src/types.ts";
import { testTenant } from "./support/test-tenant.ts";
import { testMap } from "./support/test-database.ts";

const known: Record<string, Partial<Session>> = {
  pinned: { scopeId: personalScope("U1"), threadRef: "web:U1:pinned", surface: "web", claudeCodeChat: true },
  mine: { scopeId: personalScope("U1"), threadRef: "web:U1:mine", surface: "web" },
  shared: { scopeId: "channel:C1", threadRef: "C1:1", surface: "web" },
  slackDm: { scopeId: personalScope("U1"), threadRef: "D1", surface: "slack" },
};

function harness(recent: string[]) {
  const turns: TurnRequest[] = [];
  let arrived = (): void => {};
  const wake = createConnectionWake({
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async (req) => {
      turns.push(req);
      arrived();
      return { status: "ok", reply: "ideas" };
    },
    sessions: {
      getForParticipant: async (id: string) => (known[id] ?? null) as Session | null,
      listParticipantPage: async (_principal: string, query: { claudeCodeRoute?: "regular" | "not-pinned" }) => ({
        sessions: recent
          .filter((threadRef) => {
            if (query.claudeCodeRoute === "regular") return threadRef === "web:U1:regular";
            return threadRef !== known.pinned?.threadRef;
          })
          .map((threadRef) => ({ threadRef }) as Session),
        next: null,
      }),
      getOrCreateByThread: async (threadRef: string) => ({ id: "created", threadRef }) as Session,
      addParticipant: async () => {},
      participantScopes: async () => [],
    },
  });
  const next = (link: Parameters<typeof wake>[0]) =>
    new Promise<TurnRequest>((resolve) => {
      arrived = () => resolve(turns.at(-1)!);
      wake(link, testTenant);
    });
  return { next, turns };
}

test("a new connection wakes the person's own web conversation once, never a shared or non-web one", async () => {
  const h = harness(["web:U1:recent"]);
  const turn = await h.next({ principal: "U1", connector: "gmail", linkId: "composio:ca_1", sessionId: "mine" });
  assert.equal(turn.conversation.threadRef, "web:U1:mine");
  assert.equal(turn.displayText, "Connected gmail");
  assert.equal(turn.origin?.kind, "automation");
  assert.match(turn.text, /^<wake reason="connection" surface="connection" connector="gmail"/);
  const shared = await h.next({ principal: "U1", connector: "notion", linkId: "composio:ca_2", sessionId: "shared" });
  assert.equal(shared.conversation.threadRef, "web:U1:recent");
  const slackDm = await h.next({ principal: "U1", connector: "exa", linkId: "composio:ca_3", sessionId: "slackDm" });
  assert.equal(slackDm.conversation.threadRef, "web:U1:recent");
  h.next({ principal: "U1", connector: "gmail", linkId: "composio:ca_1", sessionId: "mine" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.turns.length, 3);
});

test("a person with no web conversation gets a new one for the wake", async () => {
  const turn = await harness([]).next({ principal: "U1", connector: "Google", linkId: "oauth:n1" });
  assert.match(turn.conversation.threadRef, /^web:U1:/);
});

test("a connector follow-up uses a regular thread even when it originated from a pinned chat", async () => {
  const wake = await harness(["web:U1:pinned", "web:U1:regular"]).next({
    principal: "U1",
    connector: "Google",
    linkId: "oauth:pinned",
    sessionId: "pinned",
  });
  assert.equal(wake.conversation.threadRef, "web:U1:regular");
});

test("the profile owner’s connector follow-up skips chats that can still select Claude Code", async (t) => {
  const values = {
    CLAUDE_CODE_BIN: "/tmp/claude",
    CLAUDE_CODE_HOME: "/tmp/profile",
    CLAUDE_CODE_OWNER: "U1",
    CLAUDE_CODE_TENANT: testTenant.id,
  };
  const previous = { ...process.env };
  Object.assign(process.env, values);
  t.after(() => {
    for (const key of Object.keys(values)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const followUp = await harness(["web:U1:unpinned", "web:U1:regular"]).next({
    principal: "U1",
    connector: "Google",
    linkId: "oauth:regular-only",
    sessionId: "mine",
  });
  assert.equal(followUp.conversation.threadRef, "web:U1:regular");
});
