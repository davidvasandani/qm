import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, SESSION, settle } from "./deep-link-boot-fixture.ts";

for (const regularModels of [false, true]) {
  test(`the owner uses the server's Claude Code route ${regularModels ? "with" : "without"} regular models`, async (t) => {
    let routeUnavailable = true;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    if (!regularModels) t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 15_000 ? 20 : ms));
    let submitted: { model?: string; expectedChatRoute?: string } | undefined;
    const h = await harness({
      path: "/",
      listSessions: [],
      api(path, init) {
        if (path === "/me")
          return Response.json({
            user: "tester",
            personalScope: "personal:tester",
            org: "test",
            claudeCodeChat: true,
            individualModelAuth: true,
            modelAuthConnected: false,
          });
        if (path.startsWith("/api/runtime-config"))
          return regularModels
            ? Response.json(runtimeConfig)
            : Response.json({ error: "Unavailable" }, { status: 503 });
        if (path.startsWith("/api/turn?")) {
          if (routeUnavailable) {
            if (!regularModels) {
              const signal = init?.signal;
              assert.ok(signal);
              return new Promise<Response>((_resolve, reject) => {
                if (signal.aborted) reject(signal.reason);
                else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              });
            }
            return Response.json({ error: "Route lookup unavailable" }, { status: 503 });
          }
          return Response.json({ model: "claude-code" });
        }
        if (path === "/api/turn") {
          submitted = JSON.parse(String(init?.body));
          return Response.json({ status: "queued" });
        }
        return undefined;
      },
    });
    try {
      h.releaseSessions();
      await h.boot();
      const composer = h.visibleConversation();
      assert.match(composer.state.threadRef ?? "", /^web:tester:welcome:/);
      const retry = () =>
        Array.from(composer.state.host?.querySelectorAll<HTMLButtonElement>(".composer-wrap button") ?? []).find(
          (button) => button.textContent?.trim() === "Retry",
        );
      await settle(() => !!retry());
      assert.ok(retry());
      routeUnavailable = false;
      retry()!.click();
      await settle(() => !!composer.state.host?.querySelector("textarea"));
      const input = composer.state.host!.querySelector<HTMLTextAreaElement>("textarea")!;
      assert.ok(input);
      assert.match(composer.state.host!.textContent ?? "", /Claude Code/);
      assert.doesNotMatch(composer.state.host!.textContent ?? "", /Could not load runtime settings/);
      assert.equal(composer.state.host!.querySelector<HTMLButtonElement>(".composer-attach")?.disabled, true);
      const paste = new window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", {
        value: { items: [{ kind: "file", getAsFile: () => new window.File(["a"], "a.txt") }] },
      });
      input.dispatchEvent(paste);
      assert.match(composer.state.host!.textContent ?? "", /supports text only/);
      input.value = "hello";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      assert.equal(composer.state.host!.querySelector<HTMLButtonElement>(".send-btn")?.disabled, false);
      input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await settle(() => h.requests.includes("/api/turn"));
      assert.ok(h.requests.includes("/api/turn"));
      assert.ok(submitted);
      assert.equal(submitted.model, undefined);
      assert.equal(submitted.expectedChatRoute, "claude-code");
      await settle(() => composer.state.agent?.state.isStreaming === false);
    } finally {
      await h.close();
    }
  });
}

test("a profile failure restores the unsent Claude Code draft", async () => {
  let available = true;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code", available });
      if (path === "/api/turn") {
        available = false;
        return Response.json(
          { error: "claude_code_unavailable", message: "Claude Code is unavailable." },
          { status: 503 },
        );
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await settle(() => !!h.visibleConversation().state.host?.querySelector("textarea"));
    const conversation = h.visibleConversation();
    const input = conversation.state.host?.querySelector<HTMLTextAreaElement>("textarea");
    assert.ok(input);
    input.value = "Keep my unsent message";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle(
      () =>
        conversation.state.claudeCodeRoute === "unavailable" &&
        conversation.composer.state.draft === "Keep my unsent message",
    );
    assert.equal(conversation.state.claudeCodeRoute, "unavailable");
    assert.equal(conversation.composer.state.draft, "Keep my unsent message");
  } finally {
    await h.close();
  }
});

test("a rejected regular draft refreshes a new Claude Code pin without resending", async () => {
  let pinned = false;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code", pinned });
      if (path === "/api/turn") {
        pinned = true;
        return Response.json(
          { error: "claude_code_incompatible", message: "This chat now uses Claude Code." },
          { status: 400 },
        );
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    h.startChatWithDraft("Keep my regular draft");
    const conversation = h.visibleConversation();
    await settle(() => !!conversation.state.host?.querySelector("textarea"));
    assert.equal(conversation.state.claudeCodeRoute, "standard");
    const input = conversation.state.host?.querySelector<HTMLTextAreaElement>("textarea");
    assert.ok(input);
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle(
      () =>
        conversation.state.claudeCodeRoute === "claude-code" &&
        conversation.composer.state.draft === "Keep my regular draft",
    );
    assert.equal(conversation.state.claudeCodeRoute, "claude-code");
    assert.equal(conversation.composer.state.draft, "Keep my regular draft");
    assert.equal(h.requests.filter((path) => path === "/api/turn").length, 1);
  } finally {
    await h.close();
  }
});

test("desktop startup identifies its surface before checking model-account setup", async () => {
  let surface: string | null = null;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me") {
        surface = new Headers(init?.headers).get("x-qm-client");
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          individualModelAuth: true,
          modelAuthConnected: false,
          ...(surface === "desktop" ? {} : { claudeCodeChat: true }),
        });
      }
      return undefined;
    },
  });
  try {
    Object.defineProperty(window, "qmDesktop", { value: {}, configurable: true });
    h.releaseSessions();
    await h.boot();
    assert.equal(surface, "desktop");
    assert.ok(document.querySelector("qm-model-connect[gate]"));
  } finally {
    await h.close();
  }
});

test("Claude Code does not satisfy personal model authentication for a standard chat", async () => {
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          claudeCodeChat: true,
          individualModelAuth: true,
          modelAuthConnected: false,
        });
      if (path.startsWith("/api/turn?")) return Response.json({ model: null });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const host = h.visibleConversation().state.host;
    await settle(() => !!host?.querySelector("qm-model-connect[gate]"));
    assert.ok(host?.querySelector("qm-model-connect[gate]"));
    assert.equal(host?.querySelector("textarea"), null);
  } finally {
    await h.close();
  }
});

test("a generated regular prompt stays in the draft behind the model connection gate", async () => {
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          claudeCodeChat: true,
          individualModelAuth: true,
          modelAuthConnected: false,
        });
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const initial = h.visibleConversation();
    await settle(() => !!initial.state.host?.querySelector("textarea"));
    const draft = initial.state.host!.querySelector<HTMLTextAreaElement>("textarea")!;
    draft.value = "Unrelated unsent draft";
    draft.dispatchEvent(new window.Event("input", { bubbles: true }));
    const longPrompt = "Compare the results for this search ".repeat(800);
    await h.promptNewRegularChat(longPrompt);
    const conversation = h.visibleConversation();
    assert.equal(conversation.state.claudeCodeRoute, "standard");
    assert.equal(conversation.composer.state.draft, longPrompt);
    assert.ok(conversation.state.host?.querySelector("qm-model-connect[gate]"));
    assert.equal(h.requests.includes("/api/turn"), false);
    const thread = conversation.state.threadRef!;
    const other = h.visibleConversation();
    other.newChat();
    assert.equal(other.composer.state.draft, "Unrelated unsent draft");
    await settle(() => other.state.claudeCodeRoute === "claude-code");
    assert.equal(other.state.claudeCodeRoute, "claude-code");
    const unstarted = {
      ...SESSION,
      createdAt: Date.now(),
      threadRef: thread,
      type: "dm" as const,
      claudeCodeRoute: "claude-code" as const,
    };
    other.mountContinuable(thread, unstarted.id, null, [], null, unstarted);
    assert.equal(other.state.claudeCodeRoute, "standard");
    assert.equal(other.composer.state.draft, longPrompt);
    assert.ok(other.state.host?.querySelector("qm-model-connect[gate]"));
    other.mountContinuable(thread, unstarted.id, null, [], null, { ...unstarted, claudeCodeChat: true });
    assert.equal(other.state.claudeCodeRoute, "claude-code");
    other.mountContinuable(thread, unstarted.id, null, [], null, unstarted);
    assert.equal(other.state.claudeCodeRoute, "claude-code");
    other.newChat();
    assert.equal(other.composer.state.draft, "Unrelated unsent draft");
    h.startChatWithDraft("Fork the integration bot for me.");
    const action = h.visibleConversation();
    assert.equal(action.state.claudeCodeRoute, "standard");
    assert.equal(action.composer.state.draft, "Fork the integration bot for me.");
    action.newChat();
    assert.equal(action.composer.state.draft, "Unrelated unsent draft");
  } finally {
    await h.close();
  }
});

test("a draft typed after a generated prompt is sent is an ordinary draft", async () => {
  const session = { ...SESSION, type: "dm" as const, createdAt: Date.now() };
  const h = await harness({
    path: "/",
    listSessions: [],
    session,
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/turn") return Response.json({ status: "silent" });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sendInStartedChat(session, "Compare the results", [], { regular: true });
    await settle(
      () => h.requests.includes("/api/turn") && h.visibleConversation().state.agent?.state.isStreaming === false,
    );
    assert.ok(h.requests.includes("/api/turn"));
    const conversation = h.visibleConversation();
    const input = conversation.state.host?.querySelector<HTMLTextAreaElement>("textarea");
    assert.ok(input);
    input.value = "My own follow-up";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    window.dispatchEvent(new window.Event("pagehide"));
    const drafts = JSON.parse(localStorage.getItem("web-ui:drafts") ?? "[]") as Array<
      [string, string, unknown, unknown]
    >;
    const draft = drafts.find(([thread]) => thread === conversation.state.threadRef);
    assert.equal(draft?.[1], "My own follow-up");
    assert.equal(draft?.[3] === true, false);
  } finally {
    await h.close();
  }
});

test("a generated prompt edited during runtime setup is left unsent", async () => {
  let runtimeStalled = false;
  const configured = Promise.withResolvers<Response>();
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config"))
        return runtimeStalled ? configured.promise.then((response) => response.clone()) : Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    runtimeStalled = true;
    window.dispatchEvent(new Event("model-account-changed"));
    const pending = h.promptNewRegularChat("Compare the results");
    await settle(() => h.visibleConversation().composer.state.draft === "Compare the results");
    const conversation = h.visibleConversation();
    assert.equal(conversation.composer.state.draft, "Compare the results");
    conversation.composer.state.draft = "Review this edit before sending";
    configured.resolve(Response.json(runtimeConfig));
    await pending;
    assert.equal(conversation.composer.state.draft, "Review this edit before sending");
    assert.equal(h.requests.includes("/api/turn"), false);
  } finally {
    configured.resolve(Response.json(runtimeConfig));
    await h.close();
  }
});

test("a started Claude Code chat sends while regular runtime configuration is loading", async () => {
  let runtimeStalled = false;
  const stalled = Promise.withResolvers<Response>();
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          claudeCodeChat: true,
        });
      if (path.startsWith("/api/runtime-config"))
        return runtimeStalled ? stalled.promise : Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/turn") return Response.json({ status: "queued" });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    runtimeStalled = true;
    window.dispatchEvent(new Event("model-account-changed"));
    const sending = h.sendInStartedChat({ ...SESSION, type: "dm", createdAt: Date.now() }, "hello");
    await settle(() => h.requests.includes("/api/turn"));
    assert.ok(h.requests.includes("/api/turn"));
    await sending;
  } finally {
    stalled.resolve(Response.json(runtimeConfig));
    await h.close();
  }
});

test("a newly saved to-do chat sends through the regular agent", async () => {
  let regular = false;
  const session = { ...SESSION, type: "dm" as const, createdAt: Date.now() };
  const h = await harness({
    path: "/",
    listSessions: [],
    session,
    api(path, init) {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          claudeCodeChat: true,
        });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/turn") {
        regular = (JSON.parse(String(init?.body)) as { regularChat?: boolean }).regularChat === true;
        return Response.json({ status: "silent" });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sendInStartedChat(session, "Open the referenced resource", [], { regular: true });
    await settle(() => regular);
    assert.equal(regular, true, JSON.stringify(h.requests));
  } finally {
    await h.close();
  }
});

test("a direct agent prompt waits for the owner route", async () => {
  const ownerRoute = Promise.withResolvers<Response>();
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          claudeCodeChat: true,
        });
      if (path.startsWith("/api/turn?")) return ownerRoute.promise.then((response) => response.clone());
      if (path === "/api/turn") return Response.json({ status: "silent" });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    conversation.newChat();
    const send = conversation.state.agent?.prompt("hello");
    assert.ok(send);
    await settle(() => h.requests.some((path) => path.startsWith("/api/turn?")));
    assert.ok(!h.requests.includes("/api/turn"));
    ownerRoute.resolve(Response.json({ model: "claude-code" }));
    await send;
    assert.ok(h.requests.includes("/api/turn"), JSON.stringify(h.requests));
  } finally {
    ownerRoute.resolve(Response.json({ model: "claude-code" }));
    await h.close();
  }
});

test("a saved Claude Code chat remains pinned when its profile is disabled", async () => {
  const session = { ...SESSION, type: "dm" as const, createdAt: Date.now(), claudeCodeRoute: "unavailable" as const };
  let stop: unknown;
  const h = await harness({
    path: "/",
    listSessions: [session],
    session,
    api(path, init) {
      if (path === "/me") return Response.json({ user: "tester", personalScope: "personal:tester", org: "test" });
      if (path === "/api/turn") {
        stop = JSON.parse(String(init?.body));
        return Response.json({ status: "silent", stopped: true });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.openSession(session);
    const host = h.visibleConversation().state.host;
    await settle(() => host?.textContent?.includes("Claude Code is unavailable") === true);
    assert.match(host?.textContent ?? "", /Claude Code is unavailable/);
    assert.equal(host?.querySelector("textarea"), null);
    const button = [...(host?.querySelectorAll("button") ?? [])].find((el) => el.textContent?.trim() === "Stop");
    assert.ok(button);
    button.click();
    await settle(() => stop !== undefined);
    assert.deepEqual(stop, { threadRef: session.threadRef, scopeId: session.scopeId, text: "stop", stopOnly: true });
    assert.ok(!h.requests.some((path) => path.startsWith("/api/turn?")));
  } finally {
    await h.close();
  }
});

test("a refreshed transcript switches the open composer to the regular route after sharing", async () => {
  const session = { ...SESSION, type: "dm" as const, createdAt: Date.now(), claudeCodeRoute: "claude-code" as const };
  const h = await harness({ path: "/", listSessions: [session], session });
  try {
    h.releaseSessions();
    await h.boot();
    await h.openSession(session);
    const conversation = h.visibleConversation();
    assert.equal(conversation.state.claudeCodeRoute, "claude-code");
    const { claudeCodeRoute: _route, ...shared } = session;
    await conversation.applyTranscript(
      session,
      { session: { ...shared, type: "group", scopeId: `group:${session.threadRef}` }, items: [] },
      null,
      conversation.transcriptAnchor(),
    );
    assert.equal(conversation.state.claudeCodeRoute, "standard");
    assert.notEqual(conversation.composer.currentModelOption()?.model.id, "claude-code");
  } finally {
    await h.close();
  }
});

test("Fire and Forget shows and sends the regular model in an owner chat", async () => {
  let stallRegular = false;
  const waiting = Promise.withResolvers<Response>();
  let sent: { model?: string; fireAndForget?: boolean } | undefined;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          claudeCodeChat: true,
        });
      if (path.startsWith("/api/runtime-config")) return stallRegular ? waiting.promise : Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/turn") {
        sent = JSON.parse(String(init?.body));
        return Response.json({ status: "queued", runId: "fire-1" });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    stallRegular = true;
    window.dispatchEvent(new Event("model-account-changed"));
    const threadRef = conversation.newChat();
    conversation.armFireAndForget();
    assert.equal(conversation.state.fireAndForget, true);
    waiting.resolve(Response.json(runtimeConfig));
    await settle(
      () => conversation.state.threadRef === threadRef && conversation.state.claudeCodeRoute === "claude-code",
    );
    assert.equal(conversation.state.sessionId, null);
    assert.equal(conversation.state.claudeCodeRoute, "claude-code");
    assert.equal(conversation.state.fireAndForget, true);
    assert.notEqual(conversation.composer.currentModelOption()?.model.id, "claude-code");
    await settle(
      () => conversation.state.host?.querySelector(".send-btn")?.getAttribute("aria-label") === "Fire and forget",
    );
    const host = conversation.state.host!;
    assert.doesNotMatch(host.querySelector(".composer-left")?.textContent ?? "", /Claude Code/);
    const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
    input.value = "fire this";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle(() => !!sent);
    assert.equal(sent?.fireAndForget, true);
    assert.ok(sent?.model);
    assert.notEqual(sent?.model, "claude-code");
  } finally {
    waiting.resolve(Response.json(runtimeConfig));
    await h.close();
  }
});

for (const [label, steered] of [
  ["an owner draft stays on disk until the chat send is admitted", false],
  ["a successful typed stop clears its retained draft without creating a run", true],
] as const) {
  test(label, async () => {
    const response = Promise.withResolvers<Response>();
    const session = { ...SESSION, type: "dm" as const, createdAt: Date.now() };
    const h = await harness({
      path: "/",
      listSessions: [],
      session,
      api(path) {
        if (path === "/me")
          return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
        if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
        if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
        if (path === "/api/turn") return response.promise;
        return undefined;
      },
    });
    try {
      h.releaseSessions();
      await h.boot();
      const text = steered ? "stop" : "Keep this message if the browser reloads";
      const sending = h.sendInStartedChat(session, text);
      await settle(() => h.requests.includes("/api/turn"));
      assert.ok((localStorage.getItem("web-ui:drafts") ?? "").includes(text));
      response.resolve(
        steered
          ? Response.json({ status: "silent", steered: true })
          : Response.json({ error: "unavailable" }, { status: 503 }),
      );
      await sending;
      const draftRemains = () => (localStorage.getItem("web-ui:drafts") ?? "").includes(text);
      if (steered) await settle(() => !draftRemains());
      assert.equal(draftRemains(), !steered);
    } finally {
      response.resolve(Response.json({ status: "silent" }));
      await h.close();
    }
  });
}

test("a new chat does not inherit another chat's awaiting draft", async () => {
  const response = Promise.withResolvers<Response>();
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/turn") return response.promise;
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    const first = conversation.newChat();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    const sending = conversation.composer.submit("This belongs to the first chat");
    await settle(() => h.requests.includes("/api/turn"));
    assert.ok(h.requests.includes("/api/turn"));
    assert.notEqual(conversation.newChat(), first);
    assert.equal(conversation.composer.state.draft, "");
    response.resolve(Response.json({ status: "silent" }));
    await sending;
  } finally {
    response.resolve(Response.json({ status: "silent" }));
    await h.close();
  }
});

test("reopening checks submission before restoring the draft and retries with its original key", async () => {
  const nonce = "94df0c34-9fe7-4b60-989a-66d16d64560a";
  const token = `send:${nonce}`;
  const session = { ...SESSION, type: "dm" as const, createdAt: Date.now() };
  const lookup = Promise.withResolvers<Response>();
  let submitted: string | undefined;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path.startsWith("/api/runs/active?") && path.includes(nonce)) return lookup.promise;
      if (path === "/api/turn") {
        submitted = (JSON.parse(String(init?.body)) as { idempotencyKey?: string }).idempotencyKey;
        return Response.json({ status: "silent" });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    localStorage.setItem(
      "web-ui:drafts",
      JSON.stringify([[session.threadRef, "Retained message", null, null, null, null, token]]),
    );
    const conversation = h.visibleConversation();
    conversation.newChat(undefined, session.threadRef);
    await settle(() => h.requests.some((path) => path.includes(nonce)));
    assert.ok(h.requests.some((path) => path.includes(nonce)));
    assert.equal(conversation.composer.state.draft, "");
    assert.equal(conversation.state.host?.querySelector(".composer-wrap textarea"), null);
    await conversation.composer.submit("Do not overwrite the pending message");
    assert.equal(submitted, undefined);
    lookup.resolve(Response.json({ runId: null, run: null, recovery: { drafts: [], settled: [], missing: [token] } }));
    await settle(() => conversation.composer.state.draft === "Retained message");
    assert.equal(conversation.composer.state.draft, "Retained message");
    await conversation.composer.submit();
    assert.equal(submitted, nonce);
  } finally {
    lookup.resolve(Response.json({ runId: null, run: null }));
    await h.close();
  }
});

test("switching a started Hidden Chat to the regular model carries its draft only in memory", async () => {
  const retry = Promise.withResolvers<Response>();
  let discards = 0;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path.startsWith("/api/ephemeral?") && init?.method === "DELETE") {
        if (++discards === 1) return Response.json({ error: "Try again" }, { status: 503 });
        return retry.promise;
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    const original = conversation.newTemporaryChat();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    conversation.state.sessionId = SESSION.id;
    conversation.composer.state.draft = "Keep this private draft";
    conversation.redraw();
    const switchModel = Array.from(conversation.state.host?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.trim() === "Discard and start a new Hidden Chat with a regular model",
    );
    assert.ok(switchModel);
    switchModel.click();
    assert.equal(conversation.state.threadRef, original);
    const retryButton = () =>
      [...(conversation.state.host?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent?.trim() === "Retry discard",
      );
    await settle(() => !!retryButton());
    assert.ok(retryButton());
    assert.equal(conversation.state.threadRef, original);
    retryButton()!.click();
    await settle(() => discards === 2);
    assert.equal(discards, 2);
    assert.equal(conversation.state.threadRef, original);
    retry.resolve(Response.json({ deleted: true }));
    await settle(() => conversation.state.threadRef !== original);
    assert.notEqual(conversation.state.threadRef, original);
    assert.equal(conversation.state.ephemeral, true);
    assert.equal(conversation.state.claudeCodeRoute, "standard");
    assert.equal(conversation.composer.state.draft, "Keep this private draft");
    assert.doesNotMatch(localStorage.getItem("web-ui:drafts") ?? "", /Keep this private draft/);
  } finally {
    retry.resolve(Response.json({ deleted: true }));
    await h.close();
  }
});

test("switching to a regular chat keeps its draft separate from a carried new-chat draft", async () => {
  const session = { ...SESSION, type: "dm" as const, createdAt: Date.now() };
  const h = await harness({
    path: "/",
    listSessions: [],
    session,
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.openSession(session);
    const conversation = h.visibleConversation();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    const attachment = { blobId: "source-file", name: "source.txt", sizeBytes: 4, mimetype: "text/plain" };
    const carried = { ...attachment, blobId: "carried-file", name: "carried.txt" };
    localStorage.setItem(
      "web-ui:drafts",
      JSON.stringify([["__new-chat__:tester", "Carried text", null, null, [carried]]]),
    );
    conversation.composer.state.draft = "Source text";
    conversation.composer.loadRecoveredAttachments([attachment]);
    conversation.redraw();
    const button = Array.from(conversation.state.host?.querySelectorAll("button") ?? []).find(
      (option) => option.textContent?.trim() === "Start regular chat",
    );
    assert.ok(button);
    button.click();
    assert.equal(conversation.state.claudeCodeRoute, "standard");
    assert.equal(conversation.composer.state.draft, "Source text");
    assert.equal(conversation.composer.state.attachments.length, 1);
    window.dispatchEvent(new Event("pagehide"));
    const stored = JSON.parse(localStorage.getItem("web-ui:drafts") ?? "[]") as Array<
      [string, string, unknown, unknown, unknown]
    >;
    assert.deepEqual(stored.find(([key]) => key === "__new-chat__:tester")?.[4], [carried]);
    assert.deepEqual(stored.find(([key]) => key === conversation.state.threadRef)?.[4], [attachment]);
  } finally {
    await h.close();
  }
});

test("a new chat carries drafts only within its scope and leaves explicit thread drafts intact", async () => {
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) {
        const scopeId = new URL(path, "http://test").searchParams.get("scopeId") ?? runtimeConfig.scopeId;
        return Response.json({ ...runtimeConfig, scopeId });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const project = { scopeId: "group:project-one", name: "One" };
    const existing = "web:tester:300cac70-f319-4136-911a-587dd6c4ee08";
    localStorage.setItem(
      "web-ui:drafts",
      JSON.stringify([
        ["__new-chat__:tester", "Personal draft"],
        [`__scoped-new-chat__:${JSON.stringify(["tester", project.scopeId])}`, "Project draft"],
        [existing, "Thread draft"],
      ]),
    );
    const conversation = h.visibleConversation();
    conversation.newChat(project);
    assert.equal(conversation.composer.state.draft, "Project draft");
    conversation.newChat({ scopeId: "group:project-two", name: "Two" });
    assert.equal(conversation.composer.state.draft, "");
    conversation.newChat(project, existing);
    assert.equal(conversation.composer.state.draft, "Thread draft");
    conversation.newChat();
    assert.equal(conversation.composer.state.draft, "Personal draft");
  } finally {
    await h.close();
  }
});

test("impersonation opens the composer without altering a retained submission", async () => {
  const token = "send:retained-while-impersonated";
  const held = JSON.stringify([[SESSION.threadRef, "Retained message", null, null, null, null, token]]);
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          impersonatedBy: "operator",
        });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/runs/active?")) return Response.json({ runId: null, run: null });
      if (path === "/api/turn") return Response.json({ status: "silent" });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    localStorage.setItem("web-ui:drafts", held);
    const conversation = h.visibleConversation();
    conversation.newChat(undefined, SESSION.threadRef);
    await settle(() => Boolean(conversation.state.host?.querySelector(".composer-wrap textarea")));
    assert.ok(conversation.state.host?.querySelector(".composer-wrap textarea"));
    assert.equal(conversation.composer.state.draft, "");
    await conversation.composer.submit("An impersonated message");
    assert.equal(localStorage.getItem("web-ui:drafts"), held);
    assert.ok(!h.requests.some((path) => path.includes("retained-while-impersonated")));
  } finally {
    await h.close();
  }
});

test("reopening a Hidden Chat keeps recovery out of browser draft storage", async () => {
  const token = "send:hidden-stale-draft";
  const held = JSON.stringify([[SESSION.threadRef, "stale persisted draft", null, null, null, null, token]]);
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/runs/active?")) return Response.json({ runId: null, run: null });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    localStorage.setItem("web-ui:drafts", held);
    const conversation = h.visibleConversation();
    const hidden = { ...SESSION, type: "dm" as const, createdAt: Date.now(), ephemeral: true, claudeCodeChat: true };
    conversation.mountContinuable(hidden.threadRef, hidden.id, hidden.scopeId, [], null, hidden);
    assert.equal(conversation.state.ephemeral, true);
    assert.equal(conversation.composer.state.draft, "");
    assert.equal(localStorage.getItem("web-ui:drafts"), held);
    assert.ok(!h.requests.some((path) => path.includes("hidden-stale-draft")));
  } finally {
    await h.close();
  }
});

test("a Hidden Chat reservation arriving after pagehide cannot resume the send", async () => {
  const reservation = Promise.withResolvers<Response>();
  const preparing = Promise.withResolvers<void>();
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/ephemeral" && init?.method === "POST") {
        preparing.resolve();
        return reservation.promise;
      }
      if (path.startsWith("/api/ephemeral?")) return Response.json({ deleted: true });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    const thread = conversation.newTemporaryChat();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    const sending = conversation.composer.submit("message that must remain discarded");
    await preparing.promise;
    window.dispatchEvent(new Event("pagehide"));
    reservation.resolve(Response.json({ reserved: true }));
    await sending;
    assert.ok(!h.requests.includes("/api/turn"));
    assert.equal(h.requests.filter((path) => path.startsWith("/api/ephemeral?")).length, 2);
    const restored = Object.assign(new Event("pageshow"), { persisted: true });
    window.dispatchEvent(restored);
    await settle(() => conversation.state.threadRef !== thread);
    assert.notEqual(conversation.state.threadRef, thread);
    assert.equal(conversation.state.ephemeral, true);
  } finally {
    reservation.resolve(Response.json({ reserved: true }));
    await h.close();
  }
});

test("browser Back retries a failed Hidden Chat discard before replacing the chat", async () => {
  const retry = Promise.withResolvers<Response>();
  let keepalive = 0;
  let normal = 0;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path.startsWith("/api/ephemeral?")) {
        if (init?.keepalive) {
          keepalive++;
          return Promise.reject(new TypeError("keepalive failed"));
        }
        normal++;
        if (normal === 1) return Response.json({ error: "discard failed" }, { status: 503 });
        return retry.promise;
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    const hidden = { ...SESSION, type: "dm" as const, createdAt: Date.now(), ephemeral: true, claudeCodeChat: true };
    conversation.mountContinuable(
      hidden.threadRef,
      null,
      hidden.scopeId,
      [{ role: "user", content: "A pending first send", timestamp: Date.now() }],
      null,
      hidden,
    );
    window.dispatchEvent(new Event("pagehide"));
    assert.equal(keepalive, 1);
    assert.ok(conversation.state.agent);
    conversation.state.agent.state.messages = [];
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    assert.equal(normal, 1);
    assert.equal(conversation.state.threadRef, hidden.threadRef);
    const retryButton = () => conversation.state.host?.querySelector<HTMLButtonElement>(".composer-error button");
    await settle(() => Boolean(retryButton()));
    assert.match(conversation.state.host?.textContent ?? "", /discard failed/);
    assert.equal(conversation.state.host?.querySelector("textarea"), null);
    assert.equal(retryButton()?.textContent, "Retry discard");
    retryButton()!.click();
    assert.equal(normal, 2);
    assert.equal(conversation.state.threadRef, hidden.threadRef);
    retry.resolve(Response.json({ deleted: true }));
    await settle(() => conversation.state.threadRef !== hidden.threadRef);
    assert.notEqual(conversation.state.threadRef, hidden.threadRef);
    assert.equal(conversation.state.ephemeral, true);
    assert.equal(normal, 2);
  } finally {
    retry.resolve(Response.json({ deleted: true }));
    await h.close();
  }
});

test("an unsent queued Hidden Chat message returns to the open composer only", async () => {
  const firstTurn = Promise.withResolvers<Response>();
  const starting = Promise.withResolvers<void>();
  const queuedRun = "8412d870-6381-4fdb-9f37-6a90ee655eb9";
  let recoveryLookups = 0;
  const queuedText = "private queued follow-up";
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/ephemeral") return Response.json({ reserved: true });
      if (path === "/api/turn") {
        const { text } = JSON.parse(String(init?.body)) as { text: string };
        if (text === queuedText) return Response.json({ status: "queued", runId: queuedRun });
        starting.resolve();
        return firstTurn.promise;
      }
      if (path.startsWith("/api/runs/active?")) {
        const query = new URLSearchParams(path.split("?")[1]);
        if (!query.has("recover")) return Response.json({ runId: null, run: null });
        assert.deepEqual(query.getAll("recover"), [queuedRun]);
        assert.equal(query.get("hidden"), "1");
        if (++recoveryLookups === 1) return Response.json({ error: "Temporary failure" }, { status: 503 });
        return Response.json({
          runId: null,
          run: null,
          recovery: {
            drafts: [],
            missing: [],
            settled: [queuedRun],
            hiddenUnsent: [{ id: queuedRun, routeChanged: false }],
          },
        });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    const thread = conversation.newTemporaryChat();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    const sending = conversation.composer.submit("first message");
    await starting.promise;
    await conversation.composer.submit(queuedText);
    assert.equal(conversation.composer.queuedRunsFor(thread)[0]?.text, queuedText);
    firstTurn.resolve(Response.json({ status: "silent" }));
    await sending;
    await settle(() => recoveryLookups >= 1);
    assert.equal(conversation.composer.state.draft, "");
    conversation.catchUp();
    await settle(() => conversation.composer.state.draft === queuedText);
    assert.equal(conversation.composer.state.draft, queuedText);
    assert.equal(conversation.composer.state.error, "A queued message was not sent.");
    assert.ok(!localStorage.getItem("web-ui:drafts")?.includes(queuedText));
  } finally {
    firstTurn.resolve(Response.json({ status: "silent" }));
    await h.close();
  }
});

test("a core without run recovery lets the user review a retained draft", async () => {
  const text = "Check this uncertain send";
  const token = "send:old-core";
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me") return Response.json({ user: "tester", personalScope: "personal:tester", org: "test" });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/runs/active?")) return Response.json({ runId: null, run: null });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    localStorage.setItem("web-ui:drafts", JSON.stringify([[SESSION.threadRef, text, null, null, null, null, token]]));
    const conversation = h.visibleConversation();
    conversation.newChat(undefined, SESSION.threadRef);
    await settle(() => conversation.composer.state.draft === text);
    assert.equal(conversation.composer.state.draft, text);
    assert.match(conversation.composer.state.error, /review your draft/i);
    assert.ok(!h.requests.includes("/api/turn"));
    assert.ok(localStorage.getItem("web-ui:drafts")?.includes(token));
  } finally {
    await h.close();
  }
});

test("reloading while a submitted message is still pending keeps its retained draft", async () => {
  const thread = "web:tester:994fde33-4199-4e89-a59c-a81ae5b503d8";
  const token = "send:6c7142e5-c8f4-4e01-972e-4161eb5fc4fc";
  const text = "Still waiting for the server to save this";
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path.startsWith("/api/runs/active?"))
        return Response.json({ runId: null, run: null, recovery: { drafts: [], settled: [], missing: [] } });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    localStorage.setItem("web-ui:drafts", JSON.stringify([[thread, text, null, null, null, null, token]]));
    const conversation = h.visibleConversation();
    conversation.newChat(undefined, thread);
    await settle(() => h.requests.some((path) => path.includes(encodeURIComponent(token))));
    await settle(() => conversation.state.checkingDraft === undefined);
    assert.equal(conversation.state.checkingDraft, undefined);
    assert.equal(conversation.composer.state.draft, "");
    assert.ok(localStorage.getItem("web-ui:drafts")?.includes(text));
  } finally {
    await h.close();
  }
});

test("the Claude Code default allows files when the composer routes to a bot", async () => {
  const session = { ...SESSION, personaId: "atlas" };
  const attachment = { blobId: "bot-file", name: "plan.txt", sizeBytes: 4, mimetype: "text/plain" };
  let submitted:
    { attachments?: Array<{ blobId: string }>; threadRef?: string; expectedChatRoute?: string } | undefined;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) {
        const isBot = new URL(path, "http://test").searchParams.get("threadRef") === session.threadRef;
        return Response.json({ model: isBot ? "test-model" : "claude-code" });
      }
      if (path === "/api/personas")
        return Response.json({
          personas: [{ id: "atlas", name: "Atlas", description: "Reads plans", icon: { kind: "emoji", value: "🧭" } }],
        });
      if (path === "/api/personas/route") return Response.json({ personaId: "atlas" });
      if (path === "/api/sessions" && init?.method === "POST") return Response.json({ session });
      if (path === `/api/sessions/${session.id}/persona` && init?.method === "PUT")
        return Response.json({ persona: { sessionModelId: "test-model" } });
      if (path === "/api/turn") {
        submitted = JSON.parse(String(init?.body));
        return Response.json({ status: "silent" });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    const attachButton = () => conversation.state.host?.querySelector<HTMLButtonElement>(".composer-attach");
    assert.equal(attachButton()?.disabled, true);
    const input = conversation.state.host?.querySelector<HTMLTextAreaElement>("textarea");
    assert.ok(input);
    input.value = "Atlas, read this plan.";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle(() => attachButton()?.disabled === false);
    assert.equal(attachButton()?.disabled, false);
    conversation.composer.loadRecoveredAttachments([attachment]);
    await conversation.composer.submit();
    await settle(() => Boolean(submitted));
    assert.equal(submitted?.threadRef, session.threadRef);
    assert.equal(submitted?.expectedChatRoute, "regular");
    assert.deepEqual(submitted?.attachments, [attachment]);
  } finally {
    await h.close();
  }
});

test("an expired unmatched submission restores the draft and retires the recovery marker", async () => {
  const thread = "web:tester:994fde33-4199-4e89-a59c-a81ae5b503d8";
  const token = "send:6c7142e5-c8f4-4e01-972e-4161eb5fc4fc";
  const text = "An unsent message from yesterday";
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path.startsWith("/api/runs/active?"))
        return Response.json({ runId: null, run: null, recovery: { drafts: [], settled: [], missing: [token] } });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    localStorage.setItem("web-ui:drafts", JSON.stringify([[thread, text, null, null, null, null, token]]));
    localStorage.setItem("web-ui:queued-run-recovery", JSON.stringify([[thread, token, Date.now() - 172_800_000]]));
    const conversation = h.visibleConversation();
    conversation.newChat(undefined, thread);
    await settle(() => conversation.composer.state.draft === text);
    assert.ok(localStorage.getItem("web-ui:drafts")?.includes(text));
    assert.ok(!localStorage.getItem("web-ui:drafts")?.includes(token));
    assert.ok(!localStorage.getItem("web-ui:queued-run-recovery")?.includes(token));
  } finally {
    await h.close();
  }
});

test("a refused active send is restored once when draft storage is full", async (t) => {
  const runId = "12615b97-3383-42a7-85fc-e26381b1ebf4";
  const text = "Recover this prompt once";
  const reason = "Claude Code could not start.";
  const finish = Promise.withResolvers<Response>();
  let full = false;
  let pollRecovery = false;
  let recoveryPolls = 0;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/turn") return Response.json({ runId, status: "queued" });
      if (path === `/api/runs/${runId}/events`) return new Response(null, { status: 404 });
      if (path === `/api/runs/${runId}`) return finish.promise;
      if (path.startsWith("/api/runs/active?") && pollRecovery && path.includes(runId)) {
        recoveryPolls++;
        return Response.json({
          runId: null,
          run: null,
          recovery: { drafts: [{ id: runId, text, reason }], settled: [runId], missing: [] },
        });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    const storage = Object.getPrototypeOf(localStorage) as Storage;
    const setItem = storage.setItem;
    t.mock.method(storage, "setItem", function (this: Storage, key: string, value: string) {
      if (full && key === "web-ui:drafts") throw new DOMException("Storage is full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    const sending = conversation.composer.submit(text);
    const tracked = () => (localStorage.getItem("web-ui:queued-run-recovery") ?? "").includes(runId);
    await settle(tracked);
    assert.ok(tracked());
    full = true;
    finish.resolve(
      Response.json({ status: "done", result: { status: "refused", refusalKind: "claude_code_unsent", reason } }),
    );
    await sending;
    assert.equal(conversation.composer.state.draft, text);
    assert.ok(tracked());

    pollRecovery = true;
    conversation.catchUp();
    await settle(() => recoveryPolls > 0);
    assert.ok(recoveryPolls > 0);
    await settle(() => conversation.composer.state.error === reason);
    assert.equal(conversation.composer.state.draft, text);
    assert.ok(tracked());

    full = false;
    conversation.catchUp();
    await settle(() => !tracked());
    assert.ok(!tracked());
    assert.equal(conversation.composer.state.draft, text);
    const drafts = JSON.parse(localStorage.getItem("web-ui:drafts") ?? "[]") as Array<unknown[]>;
    const saved = drafts.find(([key]) => key === conversation.state.threadRef);
    assert.equal(saved?.[1], text);
    assert.deepEqual(saved?.[5], [runId]);
  } finally {
    full = false;
    finish.resolve(Response.json({ status: "done", result: { status: "silent" } }));
    await h.close();
  }
});

test("a queued steer retains its recovery token after acknowledgement", async () => {
  const running = "eef1c066-f5bc-4b2c-ac5a-e4a2dda534f9";
  const steerTs = "1712345.1";
  const finish = Promise.withResolvers<Response>();
  let steer: { midTurn?: string; idempotencyKey?: string } | undefined;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          claudeCodeChat: true,
          claudeCodeOwner: true,
        });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/turn") {
        const body = JSON.parse(String(init?.body));
        if (body.text === "Steer this run") {
          steer = body;
          return Response.json({ runId: running, steered: true, steerTs });
        }
        return Response.json({ runId: running, status: "queued" });
      }
      if (path.startsWith(`/api/runs/${running}/events`)) return new Response(null, { status: 404 });
      if (path === `/api/runs/${running}`) return finish.promise;
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    conversation.useRegularChat();
    const sending = conversation.composer.submit("Start a regular turn");
    await settle(() => conversation.hasLiveRun());
    assert.ok(conversation.hasLiveRun());
    const input = conversation.state.host?.querySelector<HTMLTextAreaElement>(".composer-wrap textarea");
    assert.ok(input);
    input.value = "Steer this run";
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    const agent = conversation.state.agent;
    assert.ok(agent);
    await settle(() => conversation.composer.waitingSteers(agent).some(({ text }) => text === "Steer this run"));
    assert.ok(conversation.composer.waitingSteers(agent).some(({ text }) => text === "Steer this run"));
    assert.equal(steer?.midTurn, "steer");
    assert.ok(steer?.idempotencyKey);
    const recovery = localStorage.getItem("web-ui:queued-run-recovery");
    assert.ok(recovery?.includes(`send:${steer.idempotencyKey}`));
    finish.resolve(Response.json({ status: "done", result: { status: "silent" } }));
    await sending;
  } finally {
    finish.resolve(Response.json({ status: "done", result: { status: "silent" } }));
    await h.close();
  }
});

test("a late Hidden Chat cleanup failure leaves the next composer alone", async () => {
  const cleanup = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/ephemeral") return Response.json({ reserved: true });
      if (path === "/api/turn") return Response.json({ status: "silent" });
      if (path.startsWith("/api/ephemeral?") && init?.method === "DELETE") {
        started.resolve();
        return cleanup.promise;
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    const hidden = conversation.newTemporaryChat();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    await conversation.composer.submit("Discard me");
    assert.notEqual(conversation.newChat(), hidden);
    await started.promise;
    cleanup.resolve(Response.json({ error: "The old chat cleanup failed" }, { status: 503 }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(conversation.composer.state.error, "");
  } finally {
    cleanup.resolve(Response.json({ deleted: true }));
    await h.close();
  }
});

test("a confirmed 403 restores a retained browser draft without waiting for a reload", async () => {
  const text = "Keep this after a confirmed rejection";
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({
          user: "tester",
          personalScope: "personal:tester",
          org: "test",
          claudeCodeChat: true,
          claudeCodeOwner: true,
        });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/turn")
        return Response.json({ error: "conversation_deleted", message: "Conversation was deleted." }, { status: 403 });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    conversation.useRegularChat();
    await conversation.composer.submit(text);
    assert.equal(conversation.composer.state.draft, text);
    assert.match(conversation.composer.state.error, /conversation was deleted/i);
    window.dispatchEvent(new Event("pagehide"));
    const drafts = JSON.parse(localStorage.getItem("web-ui:drafts") ?? "[]") as Array<unknown[]>;
    const entry = drafts.find(([thread]) => thread === conversation.state.threadRef);
    assert.equal(entry?.[1], text);
    assert.ok(!entry?.[6]);
  } finally {
    await h.close();
  }
});

test("a Hidden Chat can send to a core without the reservation route", async () => {
  let submitted: { ephemeral?: boolean; ephemeralReservation?: boolean } | undefined;
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path, init) {
      if (path === "/me") return Response.json({ user: "tester", personalScope: "personal:tester", org: "test" });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path === "/api/ephemeral") return Response.json({ error: "not_found" }, { status: 404 });
      if (path === "/api/turn") {
        submitted = JSON.parse(String(init?.body));
        return Response.json({ status: "silent" });
      }
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    conversation.newTemporaryChat();
    await settle(() => !!conversation.state.host?.querySelector("textarea"));
    await conversation.composer.submit("A legacy Hidden Chat send");
    assert.equal(submitted?.ephemeral, true);
    assert.equal(submitted?.ephemeralReservation, undefined);
  } finally {
    await h.close();
  }
});

test("a refused Hidden Chat reservation restores the draft in memory", async () => {
  const text = "Retry my private draft";
  const h = await harness({
    path: "/",
    listSessions: [],
    api(path) {
      if (path === "/me")
        return Response.json({ user: "tester", personalScope: "personal:tester", org: "test", claudeCodeChat: true });
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
      if (path === "/api/ephemeral")
        return Response.json(
          { error: "hidden_chat_unavailable", message: "Hidden Chat is unavailable." },
          { status: 409 },
        );
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    const conversation = h.visibleConversation();
    conversation.newTemporaryChat();
    await settle(() => conversation.state.claudeCodeRoute === "claude-code");
    await conversation.composer.submit(text);
    assert.equal(conversation.composer.state.draft, text);
    assert.match(conversation.composer.state.error, /hidden chat is unavailable/i);
    assert.ok(!h.requests.includes("/api/turn"));
    assert.ok(!localStorage.getItem("web-ui:drafts")?.includes(text));
  } finally {
    await h.close();
  }
});
