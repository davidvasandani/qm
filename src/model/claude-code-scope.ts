import { claudeCodeForTenant } from "../config.ts";
import { appEditSlug } from "../../plugins/chassis/src/app-edit.ts";
import { meetingIdOf } from "../api/meeting-header.ts";
import { freshWebThread, ownsWebThread, personIds, samePerson } from "../directory/person.ts";
import { hashId } from "../util/crypto.ts";
import { uuidSchema } from "../util/ids.ts";
import { personalScope, type Session, type TurnRequest } from "../types.ts";

export const CLAUDE_CODE_SHARED_CHAT_REASON = "This chat is shared. Start a personal chat to send using Claude Code.";

export function allowsClaudeCode(
  owner: string,
  actor: string,
  scope: string,
  input: Pick<
    TurnRequest,
    | "clientSurface"
    | "origin"
    | "botActor"
    | "sessionSenderId"
    | "delegatingRunId"
    | "personaId"
    | "proactiveOpener"
    | "attachments"
    | "fireAndForget"
    | "conversationHeader"
    | "surfaceOrigin"
    | "surfaceBriefing"
  > & { surface?: string; conversation: Pick<TurnRequest["conversation"], "kind" | "threadRef" | "audience"> },
): boolean {
  const { threadRef, kind, audience } = input.conversation;
  const welcome = personIds(actor).some((id) => {
    const prefix = `web:${id}:welcome:`;
    return threadRef.startsWith(prefix) && uuidSchema.safeParse(threadRef.slice(prefix.length)).success;
  });
  return (
    samePerson(actor, owner) &&
    scope === personalScope(actor) &&
    input.surface === "web" &&
    input.clientSurface === "browser" &&
    input.origin?.kind === "human" &&
    kind === "dm" &&
    ownsWebThread(threadRef, actor) &&
    (freshWebThread(threadRef, actor) || welcome || threadRef === `web:${actor}:default`) &&
    (!audience || audience.every((person) => samePerson(person.externalId, actor))) &&
    !appEditSlug(threadRef, actor) &&
    !meetingIdOf(threadRef) &&
    !input.botActor &&
    !input.sessionSenderId &&
    !input.delegatingRunId &&
    !input.personaId &&
    !input.proactiveOpener &&
    !input.attachments?.length &&
    !input.fireAndForget &&
    !input.conversationHeader &&
    !input.surfaceBriefing &&
    !input.surfaceOrigin
  );
}

export function isPinnedPrivateClaudeCodeChat(session: Session, scope: string): boolean {
  return (
    session.claudeCodeChat === true && session.scopeId === scope && session.type === "dm" && session.surface === "web"
  );
}

export function isPersonalClaudeCodeSession(session: Session, scope: string): boolean {
  return (
    session.scopeId === scope &&
    session.type === "dm" &&
    session.surface === "web" &&
    !session.parentSessionId &&
    !session.sideChat &&
    !session.fireAndForget &&
    !session.personaId &&
    !session.meetingId &&
    !session.botWork
  );
}

export function isPrivateClaudeCodeChat(
  session: Session,
  scope: string,
  actor: string,
  participants: readonly string[],
): boolean {
  return (
    isPersonalClaudeCodeSession(session, scope) && participants.every((participant) => samePerson(participant, actor))
  );
}

export function usesClaudeCodeRoute(stored: Session | null, scope: string, includeEmpty = true): boolean {
  if (!stored) return includeEmpty;
  return isPersonalClaudeCodeSession(stored, scope) && (stored.claudeCodeChat ?? includeEmpty);
}

export function claudeCodeRoute(
  tenantId: string,
  user: string,
  turn: Parameters<typeof allowsClaudeCode>[3] & { regularChat?: boolean },
  stored: Session | null,
) {
  const scope = personalScope(user);
  if (turn.regularChat || !allowsClaudeCode(user, user, scope, turn)) {
    if (
      stored &&
      isPinnedPrivateClaudeCodeChat(stored, scope) &&
      turn.surface === "web" &&
      turn.origin?.kind === "human" &&
      turn.conversation.kind === "dm"
    )
      return "incompatible";
    return "regular";
  }
  const configured = samePerson(claudeCodeForTenant(tenantId)?.owner, user);
  if (!usesClaudeCodeRoute(stored, scope, configured))
    return stored && isPinnedPrivateClaudeCodeChat(stored, scope) ? "incompatible" : "regular";
  return configured ? "configured" : "unavailable";
}

export const claudeCodeApprovalDigest = (text: string): string => hashId([text], 64);
