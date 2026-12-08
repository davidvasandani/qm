import assert from "node:assert/strict";
import test from "node:test";
import { harness, runtimeConfig, settle } from "./deep-link-boot-fixture.ts";

for (const regularModels of [false, true]) {
  test(`the owner uses the server's Claude Code route ${regularModels ? "with" : "without"} regular models`, async () => {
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
            modelAuthConnected: true,
          });
        if (path.startsWith("/api/runtime-config"))
          return Response.json(regularModels ? runtimeConfig : { ...runtimeConfig, models: [], modelCatalog: {} });
        if (path.startsWith("/api/turn?")) return Response.json({ model: "claude-code" });
        if (path === "/api/turn") return Response.json({ status: "queued" });
        return undefined;
      },
    });
    try {
      h.releaseSessions();
      await h.boot();
      const composer = h.visibleConversation();
      assert.match(composer.state.threadRef ?? "", /^web:tester:welcome:/);
      await settle(() => !!composer.state.host?.querySelector("textarea"));
      const input = composer.state.host!.querySelector<HTMLTextAreaElement>("textarea")!;
      assert.ok(input);
      assert.match(composer.state.host!.textContent ?? "", /Claude Code/);
      assert.equal(composer.state.host!.querySelector<HTMLButtonElement>(".composer-attach")?.disabled, true);
      input.value = "hello";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      assert.equal(composer.state.host!.querySelector<HTMLButtonElement>(".send-btn")?.disabled, false);
      input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await settle(() => h.requests.includes("/api/turn"));
      assert.ok(h.requests.includes("/api/turn"));
    } finally {
      await h.close();
    }
  });
}
