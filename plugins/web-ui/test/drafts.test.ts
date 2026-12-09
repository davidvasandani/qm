import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  clearAllDrafts,
  clearDraft,
  clearSubmittedDraft,
  draftFullyPersisted,
  draftRevision,
  draftSubmission,
  flushDrafts,
  isGeneratedDraft,
  isRegularDraft,
  markRegularDraft,
  markDraftSubmission,
  newChatDraftKey,
  queuedRecoveryIds,
  pruneInactiveQueuedRecovery,
  updateQueuedRecovery,
  saveDraft,
  storedDraft,
  storedDraftAttachments,
  storedRecoveredDraftIds,
} from "../src/drafts.ts";

const store = new Map<string, string>();
let quota = Infinity;
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (v.length > quota) throw new DOMException("Storage is full", "QuotaExceededError");
    store.set(k, v);
  },
  removeItem: (k: string) => void store.delete(k),
};

beforeEach(() => {
  quota = Infinity;
  clearAllDrafts();
  store.clear();
});

test("acknowledged run recovery survives activity in other chats until reconciliation", () => {
  const previous = "web:me:previous";
  const current = "web:me:current";
  store.set("web-ui:queued-run-recovery", JSON.stringify([[previous, "run-a", Date.now() - 31 * 86_400_000]]));
  updateQueuedRecovery(current, ["run-b"]);
  assert.deepEqual(queuedRecoveryIds(previous), ["run-a"]);
  updateQueuedRecovery(previous, [], ["run-a"]);
  assert.deepEqual(queuedRecoveryIds(previous), []);
  assert.deepEqual(queuedRecoveryIds(current), ["run-b"]);
});

test("inactive recovery pruning removes only sends confirmed to have no remaining draft", async () => {
  const previous = "web:me:previous";
  const current = "web:me:current";
  const aged = Date.now() - 31 * 86_400_000;
  const entries = [
    [previous, "settled", aged],
    [previous, "rejected", aged],
    [previous, "pending", aged],
    [previous, "send:retained", aged],
    [previous, "send:retry", aged],
    [previous, "recent", Date.now()],
    [current, "current", aged],
  ];
  store.set("web-ui:queued-run-recovery", JSON.stringify(entries));
  saveDraft(previous, "text awaiting confirmation");
  markDraftSubmission(previous, draftRevision(previous), "send:retained");
  await pruneInactiveQueuedRecovery(current, async (thread, ids) => {
    assert.equal(thread, previous);
    assert.deepEqual(ids, ["settled", "rejected", "pending", "send:retry"]);
    updateQueuedRecovery(previous, ["send:retry"]);
    return { settled: ["settled", "rejected"], missing: ["send:retry"], drafts: [{ id: "rejected" }] };
  });
  assert.deepEqual(queuedRecoveryIds(previous), ["rejected", "pending", "send:retained", "recent", "send:retry"]);
  assert.deepEqual(queuedRecoveryIds(current), ["current"]);
  assert.equal(storedDraft(previous), "text awaiting confirmation");
});

test("a saved draft comes back for its conversation and not others", () => {
  saveDraft("web:me:a", "half-typed thought");
  assert.equal(storedDraft("web:me:a"), "half-typed thought");
  assert.equal(storedDraft("web:me:b"), "");
});

test("saving updates in place and clearing or blanking removes the entry", () => {
  saveDraft("web:me:a", "first");
  saveDraft("web:me:a", "second");
  assert.equal(storedDraft("web:me:a"), "second");
  saveDraft("web:me:a", "   ");
  assert.equal(storedDraft("web:me:a"), "");
  saveDraft("web:me:b", "kept");
  clearDraft("web:me:b");
  assert.equal(storedDraft("web:me:b"), "");
});

test("the store is LRU-capped: oldest drafts fall off, recently touched ones survive", () => {
  for (let i = 0; i < 30; i++) saveDraft(`t${i}`, `draft ${i}`);
  saveDraft("t0", "still warm");
  saveDraft("t30", "newest");
  assert.equal(storedDraft("t1"), "");
  assert.equal(storedDraft("t0"), "still warm");
  assert.equal(storedDraft("t30"), "newest");
});

test("corrupt storage is treated as empty rather than throwing", () => {
  store.set("web-ui:drafts", "{not json");
  assert.equal(storedDraft("anything"), "");
  saveDraft("web:me:a", "recovers");
  assert.equal(storedDraft("web:me:a"), "recovers");
});

test("an oversized draft is truncated instead of blowing the storage budget", () => {
  saveDraft("big", "x".repeat(50_000));
  assert.equal(storedDraft("big").length, 20_000);
});

test("the new-chat slot is scoped per user, so accounts on a shared browser don't cross", () => {
  saveDraft(newChatDraftKey("alice"), "alice's unsent text");
  assert.equal(storedDraft(newChatDraftKey("alice")), "alice's unsent text");
  assert.equal(storedDraft(newChatDraftKey("bob")), "");
  clearDraft(newChatDraftKey("alice"));
  assert.equal(storedDraft(newChatDraftKey("alice")), "");
});

test("sign-out wipes every stored draft", () => {
  saveDraft("web:me:a", "private half-thought");
  saveDraft(newChatDraftKey("me"), "more private text");
  clearAllDrafts();
  assert.equal(storedDraft("web:me:a"), "");
  assert.equal(storedDraft(newChatDraftKey("me")), "");
});

test("keystroke saves are read-your-writes but the storage write is debounced", () => {
  saveDraft("web:me:hot", "typed fast");
  assert.equal(storedDraft("web:me:hot"), "typed fast");
  assert.equal(store.get("web-ui:drafts") ?? "", "", "no synchronous storage write per keystroke");
  flushDrafts();
  assert.match(store.get("web-ui:drafts") ?? "", /typed fast/, "flush lands the pending draft");
});

test("another writer's storage update wins over a stale cache once flushed", () => {
  saveDraft("web:me:tab1", "mine");
  flushDrafts();
  store.set("web-ui:drafts", JSON.stringify([["web:me:tab2", "other tab"]]));
  assert.equal(storedDraft("web:me:tab2"), "other tab");
});

test("a generated prompt exceeding browser quota does not prevent ordinary draft persistence", () => {
  quota = 30_000;
  const prior = "Earlier generated prompt. ".repeat(750);
  saveDraft("prior", prior, true);
  flushDrafts();
  const generated = "Long action instructions. ".repeat(600);
  saveDraft("generated", generated, true);
  saveDraft("ordinary", "ordinary text remains saved");
  flushDrafts();
  assert.equal(storedDraft("generated"), generated);
  const snapshot = store.get("web-ui:drafts")!;
  assert.match(snapshot, /ordinary text remains saved/);
  assert.match(snapshot, /Earlier generated prompt/);
  assert.doesNotMatch(snapshot, /Long action instructions/);
  store.set("web-ui:drafts", snapshot + " ");
  assert.equal(storedDraft("generated"), "");
  assert.equal(isGeneratedDraft("generated"), true);
  assert.equal(isRegularDraft("generated"), true);
});

test("empty route markers have their own eviction budget across reloads", () => {
  for (let i = 0; i < 30; i++) saveDraft(`draft${i}`, `unsent ${i}`);
  for (let i = 0; i < 31; i++) markRegularDraft(`route${i}`);
  flushDrafts();
  const snapshot = store.get("web-ui:drafts");
  store.set("web-ui:drafts", snapshot + " ");
  assert.equal(storedDraft("draft0"), "unsent 0");
  assert.equal(storedDraft("draft29"), "unsent 29");
  assert.equal(isRegularDraft("route0"), false);
  assert.equal(isRegularDraft("route1"), true);
  assert.equal(isRegularDraft("route30"), true);
});

test("queued recovery persists identifiers scoped to a thread and clears them at sign-out", () => {
  updateQueuedRecovery("alice:chat", ["one", "two"]);
  updateQueuedRecovery("bob:chat", ["three"]);
  updateQueuedRecovery("alice:chat", ["one"], ["two"]);
  assert.deepEqual(queuedRecoveryIds("alice:chat"), ["one"]);
  assert.deepEqual(queuedRecoveryIds("bob:chat"), ["three"]);
  clearAllDrafts();
  assert.deepEqual(queuedRecoveryIds("alice:chat"), []);
});

test("recovered long text can be saved without changing the draft route", () => {
  const text = "long recovery ".repeat(4000);
  saveDraft("recover", text, false, true);
  assert.equal(draftFullyPersisted("recover", text), true);
  assert.equal(isRegularDraft("recover"), false);
  saveDraft("recover", text + "edited");
  assert.equal(draftFullyPersisted("recover", text + "edited"), true);
});

test("a file-only recovered draft persists its attachment reference", () => {
  const attachment = { blobId: "blob", name: "draft.txt", mimetype: "text/plain", sizeBytes: 4 };
  saveDraft("file", "", false, true, [attachment]);
  assert.equal(draftFullyPersisted("file", "", [attachment]), true);
  const snapshot = store.get("web-ui:drafts");
  store.set("web-ui:drafts", snapshot + " ");
  assert.deepEqual(storedDraftAttachments("file"), [attachment]);
});

test("a full storage quota never erases an earlier persisted generated draft", () => {
  const earlier = "saved generated instructions".repeat(1500);
  saveDraft("earlier", earlier, true);
  flushDrafts();
  const original = store.get("web-ui:drafts")!;
  quota = original.length + 100;
  saveDraft("recover", "x".repeat(1500), false, true);
  assert.equal(draftFullyPersisted("recover", "x".repeat(1500)), false);
  assert.equal(store.get("web-ui:drafts"), original);
});

test("an oversized edit keeps the previous saved draft and lets other drafts persist", () => {
  const saved = "Previously saved generated content";
  saveDraft("generated", saved, true);
  flushDrafts();
  quota = 512;
  const edited = saved.repeat(100);
  saveDraft("generated", edited, true);
  saveDraft("unrelated", "This draft still saves");
  flushDrafts();

  assert.equal(storedDraft("generated"), edited);
  assert.equal(draftFullyPersisted("generated", edited), false);
  assert.equal(draftFullyPersisted("unrelated", "This draft still saves"), true);
  store.set("web-ui:drafts", store.get("web-ui:drafts") + " ");
  assert.equal(storedDraft("generated"), saved);
  assert.equal(storedDraft("unrelated"), "This draft still saves");
});

test("an oversized recovered draft does not block storage of unrelated drafts", () => {
  quota = 512;
  const recovered = "long queued follow-up ".repeat(100);
  saveDraft("recovered", recovered, false, true, [], ["run-after-refusal"]);
  saveDraft("unrelated", "This draft still saves");
  flushDrafts();

  assert.equal(storedDraft("recovered"), recovered);
  assert.equal(draftFullyPersisted("recovered", recovered, [], ["run-after-refusal"]), false);
  assert.equal(draftFullyPersisted("unrelated", "This draft still saves"), true);
  store.set("web-ui:drafts", store.get("web-ui:drafts") + " ");
  assert.deepEqual(storedRecoveredDraftIds("recovered"), []);
  assert.equal(storedDraft("unrelated"), "This draft still saves");
});

test("a recovered run identifier remains with the draft across reload and editing", () => {
  saveDraft("recover", "same text", false, true, [], ["run-one"]);
  assert.equal(draftFullyPersisted("recover", "same text", [], ["run-one"]), true);
  assert.equal(draftFullyPersisted("recover", "same text", [], ["run-two"]), false);
  store.set("web-ui:drafts", store.get("web-ui:drafts") + " ");
  assert.deepEqual(storedRecoveredDraftIds("recover"), ["run-one"]);
  saveDraft("recover", "edited");
  assert.equal(draftFullyPersisted("recover", "edited", [], ["run-one"]), true);
});

test("a submitted draft can be reconciled after reload without removing a newer identical draft", () => {
  saveDraft("chat", "draft text");
  markDraftSubmission("chat", draftRevision("chat"), "send:old");
  flushDrafts();
  store.set("web-ui:drafts", store.get("web-ui:drafts") + " ");
  assert.equal(draftSubmission("chat"), "send:old");
  assert.equal(clearSubmittedDraft("chat", "send:other"), false);
  assert.equal(clearSubmittedDraft("chat", "send:old"), true);
  assert.equal(storedDraft("chat"), "");

  saveDraft("chat", "draft text");
  markDraftSubmission("chat", draftRevision("chat"), "send:old");
  saveDraft("chat", "draft text");
  assert.equal(clearSubmittedDraft("chat", "send:old"), false);
  assert.equal(storedDraft("chat"), "draft text");
});
