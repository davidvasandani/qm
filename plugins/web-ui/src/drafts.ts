import type { CoreAttachment } from "./core-bridge.ts";
import { appState } from "./shell-state.ts";

const DRAFTS_STORAGE_KEY = "web-ui:drafts";
const UNMATCHED_SEND_RETENTION_MS = 24 * 60 * 60 * 1000;
const RECOVERY_RETENTION_MS = 30 * UNMATCHED_SEND_RETENTION_MS;
const QUEUED_RECOVERY_KEY = "web-ui:queued-run-recovery";
const DRAFTS_CAP = 30;
const DRAFT_MAX_CHARS = 20_000;
const PERSIST_DEBOUNCE_MS = 400;

type Draft = {
  text: string;
  regular?: true;
  generated?: true;
  attachments?: CoreAttachment[];
  recoveredIds?: string[];
  submission?: string;
};
const impersonatedDrafts = new Map<string, Draft>();
let cache: Map<string, Draft> | null = null;
let cachedRaw: string | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

export function newChatDraftKey(
  user: string | null | undefined,
  scope?: string | null,
  personalScope?: string,
): string {
  if (scope && scope !== personalScope) return `__scoped-new-chat__:${JSON.stringify([user ?? "anon", scope])}`;
  return `__new-chat__:${user ?? "anon"}`;
}

export function clearAllDrafts(): void {
  impersonatedDrafts.clear();
  if (appState.me?.impersonatedBy) return;
  dropPendingPersist();
  cache = null;
  cachedRaw = null;
  try {
    localStorage.removeItem(DRAFTS_STORAGE_KEY);
    localStorage.removeItem(QUEUED_RECOVERY_KEY);
  } catch {
    void 0;
  }
}

function queuedRecoveryEntries(): Array<[string, string, number?]> {
  if (appState.me?.impersonatedBy) return [];
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(QUEUED_RECOVERY_KEY) ?? "[]");
    if (Array.isArray(saved))
      return saved.filter(
        (entry): entry is [string, string, number?] =>
          Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string",
      );
  } catch {
    void 0;
  }
  return [];
}

export function queuedRecoveryIds(threadRef: string): string[] {
  return queuedRecoveryEntries()
    .filter(([thread]) => thread === threadRef)
    .map(([, id]) => id);
}

export function updateQueuedRecovery(threadRef: string, add: readonly string[], remove: readonly string[] = []): void {
  if (appState.me?.impersonatedBy || (!add.length && !remove.length)) return;
  const entries = queuedRecoveryEntries();
  const changed = new Set([...add, ...remove]);
  const expiry = Date.now() - RECOVERY_RETENTION_MS;
  const next = entries.filter(
    ([thread, id, createdAt]) => (createdAt ?? 0) > expiry && (thread !== threadRef || !changed.has(id)),
  );
  for (const id of add) {
    const existing = entries.find(([thread, token]) => thread === threadRef && token === id);
    next.push(existing ?? [threadRef, id, Date.now()]);
  }
  try {
    localStorage.setItem(QUEUED_RECOVERY_KEY, JSON.stringify(next));
  } catch {
    void 0;
  }
}

export function forgottenQueuedRecoveryIds(threadRef: string, missing: readonly string[]): string[] {
  if (!missing.length) return [];
  const absent = new Set(missing);
  const cutoff = Date.now() - UNMATCHED_SEND_RETENTION_MS;
  return queuedRecoveryEntries().flatMap(([thread, id, createdAt]) =>
    thread === threadRef && absent.has(id) && typeof createdAt === "number" && createdAt <= cutoff ? [id] : [],
  );
}

function loadDrafts(): Map<string, Draft> {
  if (appState.me?.impersonatedBy) return impersonatedDrafts;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(DRAFTS_STORAGE_KEY);
  } catch {
    void 0;
  }
  if (cache && (persistTimer !== null ? true : raw === cachedRaw)) return cache;
  cachedRaw = raw;
  cache = new Map();
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    if (Array.isArray(parsed)) {
      for (const entry of parsed.slice(-2 * DRAFTS_CAP)) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "string") continue;
        cache.set(entry[0], {
          text: entry[1],
          ...(entry[2] === true ? { regular: true } : {}),
          ...(entry[3] === true ? { generated: true } : {}),
          ...(Array.isArray(entry[4]) ? { attachments: entry[4] as CoreAttachment[] } : {}),
          ...(Array.isArray(entry[5]) ? { recoveredIds: entry[5].filter((id) => typeof id === "string") } : {}),
          ...(typeof entry[6] === "string" ? { submission: entry[6] } : {}),
        });
      }
      trimDrafts(cache);
    }
  } catch {
    void 0;
  }
  return cache;
}

function persistNow(): void {
  dropPendingPersist();
  if (!cache) return;
  const entries = [...cache];
  const fallback = new Map<string, unknown[] | null>();
  const serialize = (key: string, draft: Draft) => [
    key,
    draft.text,
    draft.regular,
    draft.generated,
    draft.attachments,
    draft.recoveredIds,
    draft.submission,
  ];
  const save = () => {
    const raw = JSON.stringify(
      entries.flatMap(([key, draft]) => {
        const last = fallback.get(key);
        return last === null ? [] : [last ?? serialize(key, draft)];
      }),
    );
    localStorage.setItem(DRAFTS_STORAGE_KEY, raw);
    cachedRaw = raw;
  };
  try {
    save();
    return;
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "QuotaExceededError") return;
  }
  const saved = new Map<string, unknown[]>();
  try {
    const previous: unknown = JSON.parse(cachedRaw ?? "[]");
    if (Array.isArray(previous))
      for (const entry of previous)
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string")
          saved.set(entry[0], entry);
  } catch {
    void 0;
  }
  const candidates = entries
    .map(([key, draft]) => {
      const entry = saved.get(key) ?? (draft.generated ? [key, "", draft.regular, true] : null);
      return {
        key,
        entry,
        growth: JSON.stringify(serialize(key, draft)).length - (entry ? JSON.stringify(entry).length : 0),
      };
    })
    .filter(({ growth }) => growth > 0)
    .sort((a, b) => b.growth - a.growth);
  for (const { key, entry } of candidates) {
    fallback.set(key, entry);
    try {
      save();
      return;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "QuotaExceededError") return;
    }
  }
}

function schedulePersist(): void {
  if (appState.me?.impersonatedBy || persistTimer !== null) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow();
  }, PERSIST_DEBOUNCE_MS);
  (persistTimer as { unref?: () => void }).unref?.();
}

function dropPendingPersist(): void {
  if (persistTimer === null) return;
  clearTimeout(persistTimer);
  persistTimer = null;
}

export function flushDrafts(): void {
  if (persistTimer !== null) persistNow();
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", flushDrafts);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushDrafts();
  });
}

export function draftRevision(key: string): object | undefined {
  return loadDrafts().get(key);
}

export function markDraftSubmission(
  key: string,
  revision: object | undefined,
  token: string,
  attachments?: CoreAttachment[],
): void {
  const draft = loadDrafts().get(key);
  if (draft !== revision || (!draft && !attachments?.length)) return;
  writeDraft(key, { text: "", ...draft, ...(attachments?.length ? { attachments } : {}), submission: token });
}

export function draftSubmission(key: string): string | undefined {
  return loadDrafts().get(key)?.submission;
}

export function releaseDraftSubmission(key: string, token: string): void {
  const draft = loadDrafts().get(key);
  if (draft?.submission === token) writeDraft(key, { ...draft, submission: undefined });
}

export function clearSubmittedDraft(key: string, token: string): boolean {
  if (draftSubmission(key) !== token) return false;
  saveDraft(key, "", false, false, undefined, []);
  return true;
}

export function storedDraft(key: string): string {
  return loadDrafts().get(key)?.text ?? "";
}

export function storedDraftAttachments(key: string): CoreAttachment[] {
  return loadDrafts().get(key)?.attachments ?? [];
}

export function storedRecoveredDraftIds(key: string): string[] {
  return loadDrafts().get(key)?.recoveredIds ?? [];
}

export function isRegularDraft(key: string): boolean {
  return loadDrafts().get(key)?.regular === true;
}

export function isGeneratedDraft(key: string): boolean {
  return loadDrafts().get(key)?.generated === true;
}

export function markRegularDraft(key: string): void {
  writeDraft(key, { ...loadDrafts().get(key), text: storedDraft(key), regular: true });
}

export function forgetRegularDraftRoute(key: string): void {
  const previous = loadDrafts().get(key);
  if (previous?.regular) writeDraft(key, { ...previous, regular: undefined });
}

export function saveDraft(
  key: string,
  text: string,
  generated = false,
  fullLength = false,
  attachments?: CoreAttachment[],
  recoveredIds = storedRecoveredDraftIds(key),
): void {
  writeDraft(key, {
    text: generated || fullLength || storedDraft(key).length > DRAFT_MAX_CHARS ? text : text.slice(0, DRAFT_MAX_CHARS),
    ...(generated || isRegularDraft(key) ? { regular: true } : {}),
    ...(generated && text.trim() ? { generated: true } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(recoveredIds.length && (text.trim() || attachments?.length) ? { recoveredIds } : {}),
  });
}

export function draftFullyPersisted(
  key: string,
  text: string,
  attachments?: CoreAttachment[],
  recoveredIds?: string[],
): boolean {
  if (appState.me?.impersonatedBy) return true;
  flushDrafts();
  try {
    const entries = JSON.parse(localStorage.getItem(DRAFTS_STORAGE_KEY) ?? "[]") as Array<
      [string, string, unknown, unknown, CoreAttachment[]?, string[]?]
    >;
    return entries.some(
      (entry) =>
        entry[0] === key &&
        entry[1] === text &&
        JSON.stringify(entry[4] ?? []) === JSON.stringify(attachments ?? []) &&
        (!recoveredIds || JSON.stringify(entry[5] ?? []) === JSON.stringify(recoveredIds)),
    );
  } catch {
    return false;
  }
}

function writeDraft(key: string, draft: Draft): void {
  const drafts = loadDrafts();
  drafts.delete(key);
  if (draft.text.trim() || draft.attachments?.length || draft.regular) {
    drafts.set(key, draft);
    trimDrafts(drafts);
  }
  schedulePersist();
}

function trimDrafts(drafts: Map<string, Draft>): void {
  const withText: string[] = [];
  const withoutText: string[] = [];
  for (const [key, draft] of drafts) {
    (draft.text.trim() || draft.attachments?.length ? withText : withoutText).push(key);
  }
  for (const group of [withText, withoutText]) {
    for (const key of group.slice(0, Math.max(0, group.length - DRAFTS_CAP))) drafts.delete(key);
  }
}

export function clearDraft(key: string): void {
  const drafts = loadDrafts();
  if (drafts.delete(key)) schedulePersist();
}
