import { item } from "./item-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { harness, settle } from "./deep-link-boot-fixture.ts";
import type { CoreSession } from "../src/core-bridge.ts";

test("side-chat creation is absent while a Claude Code transcript is personal and returns after sharing", async () => {
  const source: CoreSession = {
    id: "pinned",
    threadRef: "web:tester:pinned",
    scopeId: "personal:tester",
    canContinue: true,
    type: "dm",
    createdAt: Date.now(),
    claudeCodeChat: true,
  };
  const h = await harness({
    path: "/s/pinned",
    session: source,
    listSessions: [source],
    items: [item("UserMessage", { seq: 0, createdAt: Date.now(), text: "Private subscription chat" })],
  });
  try {
    h.releaseSessions();
    await h.boot();
    await h.sessionsReady();
    await settle(() => Boolean(document.querySelector(".message-row p")));
    assert.ok(document.querySelector(".message-row p"));
    const selectPassage = () => {
      const paragraph = document.querySelector(".message-row p")!;
      paragraph.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
      const range = document.createRange();
      const text = paragraph.firstChild!;
      range.setStart(text, 0);
      range.setEnd(text, text.textContent!.length);
      Object.defineProperty(range, "getBoundingClientRect", { value: () => ({ left: 100, top: 150 }) });
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new window.Event("selectionchange"));
      paragraph.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
    };
    selectPassage();
    assert.equal(document.querySelector(".side-chat-discuss"), null);
    const conversation = h.visibleConversation();
    const shared: CoreSession = { ...source, type: "group", scopeId: "group:shared" };
    await conversation.applyTranscript(
      source,
      { session: shared, items: [item("UserMessage", { seq: 0, createdAt: Date.now(), text: "Shared chat" })] },
      null,
      conversation.transcriptAnchor(),
    );
    assert.equal(conversation.state.scopeId, shared.scopeId);
    await settle(() => Boolean(document.querySelector(".message-row p")));
    selectPassage();
    assert.ok(document.querySelector(".side-chat-discuss"));
  } finally {
    await h.close();
  }
});
