import type { Agent } from "@earendil-works/pi-agent-core";
import { errMessage } from "../../chassis/src/errors";
import { api, type TranscriptPage } from "./core-bridge";
import type { ConvCtx } from "./conv-types";
import { forgetRegularDraftRoute, isRegularDraft, markRegularDraft, newChatDraftKey, storedDraft } from "./drafts";
import { appState } from "./shell-state";

export function createClaudeCodeRouteController(
  ctx: ConvCtx,
  chatState: ConvCtx["chat"]["state"],
  drawActiveChat: (agent: Agent) => void,
) {
  let regularChat = false;
  let claudeCodeLookup: { agent: Agent; promise: Promise<void> } | undefined;

  function mount(
    threadRef: string,
    scopeId: string | null,
    ephemeral: boolean,
    session?: TranscriptPage["session"],
  ): boolean {
    claudeCodeLookup = undefined;
    if (session?.claudeCodeChat !== undefined) forgetRegularDraftRoute(threadRef);
    regularChat = !ephemeral && session?.claudeCodeChat === undefined && isRegularDraft(threadRef);
    const claudeOwner = appState.me;
    const checkClaudeRoute =
      !regularChat &&
      !session?.claudeCodeRoute &&
      session?.claudeCodeChat !== false &&
      (session?.claudeCodeChat === true ||
        (claudeOwner?.claudeCodeChat && (!scopeId || scopeId === claudeOwner.personalScope)));
    chatState.claudeCodeRoute = regularChat
      ? "standard"
      : (session?.claudeCodeRoute ?? (checkClaudeRoute ? "checking" : "standard"));
    return Boolean(checkClaudeRoute);
  }

  function observeSession(agent: Agent, session: NonNullable<TranscriptPage["session"]>): void {
    if (session && session.id === chatState.sessionId) {
      if (session.claudeCodeChat !== undefined && chatState.threadRef) {
        forgetRegularDraftRoute(chatState.threadRef);
        regularChat = false;
      }
      const route = regularChat ? "standard" : (session.claudeCodeRoute ?? "standard");
      if (route !== chatState.claudeCodeRoute) {
        claudeCodeLookup = undefined;
        chatState.claudeCodeRoute = route;
        const selected = ctx.composer.currentModelOption();
        if (selected) agent.state.model = selected.model;
      }
    }
  }

  function useRegularChat({ carryDraft = true }: { carryDraft?: boolean } = {}): void {
    if (!chatState.agent || chatState.agent.state.messages.length || chatState.forkSession?.claudeCodeChat) return;
    regularChat = true;
    if ((appState.me?.claudeCodeChat || appState.me?.claudeCodeOwner) && chatState.threadRef && !chatState.ephemeral) {
      markRegularDraft(chatState.threadRef);
      const carriedKey = newChatDraftKey(appState.me?.user);
      const draft = ctx.composer.state.draft;
      if (carryDraft && draft && storedDraft(carriedKey) === draft) markRegularDraft(carriedKey);
    }
    claudeCodeLookup = undefined;
    chatState.claudeCodeRoute = "standard";
    const selected = ctx.composer.currentModelOption();
    if (selected) chatState.agent.state.model = selected.model;
    drawActiveChat(chatState.agent);
  }

  function refreshClaudeCodeRoute(force = false, recoverConflict = false): Promise<void> {
    const { agent, threadRef, scopeId } = chatState;
    if (
      (regularChat && !recoverConflict) ||
      !agent ||
      !threadRef ||
      (!force && chatState.claudeCodeRoute !== "checking")
    )
      return Promise.resolve();
    if (claudeCodeLookup?.agent === agent) return claudeCodeLookup.promise;
    if (ctx.composer.state.error && chatState.claudeCodeRoute === "checking") {
      ctx.composer.state.error = "";
      drawActiveChat(agent);
    }
    const query = new URLSearchParams({ threadRef, ...(scopeId ? { scopeId } : {}) });
    const promise = api<{ model: "claude-code" | null; available?: false; pinned?: true }>(`/api/turn?${query}`)
      .then(({ model, available, pinned }) => {
        if (agent !== chatState.agent || claudeCodeLookup?.promise !== promise) return;
        if (regularChat) {
          if (!recoverConflict || !pinned) return;
          regularChat = false;
          forgetRegularDraftRoute(threadRef);
        }
        chatState.claudeCodeRoute = model === "claude-code" ? "claude-code" : "standard";
        if (model === "claude-code" && available === false) chatState.claudeCodeRoute = "unavailable";
        const selected = ctx.composer.currentModelOption();
        if (selected) agent.state.model = selected.model;
        drawActiveChat(agent);
      })
      .catch((error: unknown) => {
        if (
          agent !== chatState.agent ||
          claudeCodeLookup?.promise !== promise ||
          chatState.claudeCodeRoute !== "checking"
        )
          return;
        ctx.composer.state.error = errMessage(error, "Could not load the chat model.");
        drawActiveChat(agent);
      })
      .finally(() => {
        if (claudeCodeLookup?.promise === promise) claudeCodeLookup = undefined;
      });
    claudeCodeLookup = { agent, promise };
    return promise;
  }

  return {
    get regular() {
      return regularChat;
    },
    mount,
    observeSession,
    refreshClaudeCodeRoute,
    useRegularChat,
  };
}
