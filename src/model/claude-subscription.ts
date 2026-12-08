import { legacyClaudeOAuthEnabled } from "../config.ts";

const CLAUDE_CODE_VERSION = "2.1.333";
const CLAUDE_SUBSCRIPTION_BETAS = ["claude-code-20250219", "oauth-2025-04-20"];

export function isClaudeSubscriptionToken(key: string | undefined): boolean {
  return Boolean(key?.includes("sk-ant-oat"));
}

export function usableAnthropicKey(
  key: string | undefined,
  legacyEnabled = legacyClaudeOAuthEnabled(),
): string | undefined {
  return !legacyEnabled && isClaudeSubscriptionToken(key) ? undefined : key;
}

export function claudeSubscriptionBetas(key: string | undefined): readonly string[] {
  return legacyClaudeOAuthEnabled() && isClaudeSubscriptionToken(key) ? CLAUDE_SUBSCRIPTION_BETAS : [];
}

export function claudeSubscriptionHeaders(key: string | undefined): Record<string, string> | undefined {
  return legacyClaudeOAuthEnabled() && isClaudeSubscriptionToken(key)
    ? { "user-agent": `claude-cli/${CLAUDE_CODE_VERSION}` }
    : undefined;
}
