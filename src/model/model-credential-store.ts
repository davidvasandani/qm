import { legacyClaudeOAuthEnabled } from "../config.ts";
import { isClaudeSubscriptionToken, usableAnthropicKey } from "./claude-subscription.ts";
import { validateHeaderValue } from "node:http";
import { deriveConnectorKey } from "../connectors/connector-client-store.ts";
import {
  createEncryptedSecretStore,
  deleteReplacedSecrets,
  type SecretStoreFactory,
} from "../credentials/secret-store.ts";
import { VaultError } from "../credentials/vault-secret-store.ts";
import { errMessage } from "../util/errors.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { ModelProviderAvailability } from "./pi-models.ts";
import { MODEL_PROVIDERS, type ModelProvider } from "./provider-endpoints.ts";
import { validateCustomProviderSpec, type CustomProviderSpec } from "./custom-providers.ts";

export interface StoredModelCredential {
  provider: ModelProvider;
  secretEnc?: string;
  legacyClaudeSubscription?: boolean;
  disabled?: boolean;
  updatedAt: number;
  updatedBy: string;
}

interface ModelCredentialStatus {
  provider: ModelProvider;
  configured: boolean;
  source: "admin" | "environment" | "absent";
  updatedAt?: number;
  updatedBy?: string;
}

export interface ModelCredentialStore {
  resolve(provider: ModelProvider): Promise<string | null>;
  set(provider: ModelProvider, apiKey: string, updatedBy: string): Promise<void>;
  delete(provider: ModelProvider, updatedBy: string): Promise<void>;
  statuses(verifyAnthropic?: boolean): Promise<ModelCredentialStatus[]>;
  availability(verifyAnthropic?: boolean): Promise<ModelProviderAvailability>;
}

function credentialReadFailure(error: unknown): string {
  if (error instanceof VaultError) return `Vault HTTP ${error.status}`;
  const detail = errMessage(error);
  if (/VAULT_ADDR is not set|Vault token auth needs/.test(detail)) return "Vault is not configured";
  if (/malformed encrypted secret|authenticate data/.test(detail)) return "encrypted credential could not be decoded";
  if (error instanceof TypeError && detail === "fetch failed") return "credential backend connection failed";
  return "credential backend read failed";
}

export function createModelCredentialStore(input: {
  backing: DurableMap<StoredModelCredential>;
  keyMaterial: string | Buffer;
  secrets?: SecretStoreFactory;
  fallback?: Partial<Record<ModelProvider, string>>;
}): ModelCredentialStore & { backfillLegacyAnthropicCredential(): Promise<void> } {
  const secrets = (input.secrets ?? createEncryptedSecretStore)(
    deriveConnectorKey(input.keyMaterial, "model-credentials"),
  );

  async function record(provider: ModelProvider): Promise<StoredModelCredential | null> {
    return input.backing.get(provider);
  }

  async function resolve(provider: ModelProvider, saved: StoredModelCredential | null): Promise<string | null> {
    if (saved?.disabled) return null;
    const filterLegacy = provider === "anthropic" && !legacyClaudeOAuthEnabled();
    if (filterLegacy && saved?.legacyClaudeSubscription) return null;
    const secretEnc = saved?.secretEnc;
    const key = secretEnc ? await secrets.get(secretEnc) : input.fallback?.[provider]?.trim();
    if (filterLegacy && key && secretEnc && saved.legacyClaudeSubscription === undefined) {
      const legacy = isClaudeSubscriptionToken(key);
      await input.backing
        .update("anthropic", (current) =>
          current.secretEnc === secretEnc && current.legacyClaudeSubscription === undefined
            ? { ...current, legacyClaudeSubscription: legacy }
            : current,
        )
        .catch((error: unknown) => {
          console.warn("[model] Could not record the stored Anthropic credential type", {
            reason: credentialReadFailure(error),
          });
        });
    }
    return (filterLegacy ? usableAnthropicKey(key ?? undefined, false) : key) || null;
  }

  return {
    async backfillLegacyAnthropicCredential() {
      if (legacyClaudeOAuthEnabled()) return;
      const saved = await record("anthropic");
      if (!saved?.secretEnc || saved.disabled || saved.legacyClaudeSubscription !== undefined) return;
      try {
        await resolve("anthropic", saved);
      } catch (error) {
        console.warn("[model] Could not classify the stored Anthropic credential", {
          reason: credentialReadFailure(error),
        });
      }
    },
    async resolve(provider) {
      return resolve(provider, await record(provider));
    },

    async set(provider, apiKey, updatedBy) {
      const secret = apiKey.trim();
      if (!secret) throw new Error("API key is required");
      const actor = updatedBy.trim();
      if (!actor) throw new Error("updatedBy is required");
      const saved = await record(provider);
      const secretEnc = await secrets.put(`model-credentials/${provider}`, secret);
      await input.backing.put(provider, {
        provider,
        secretEnc,
        ...(provider === "anthropic" ? { legacyClaudeSubscription: isClaudeSubscriptionToken(secret) } : {}),
        disabled: false,
        updatedAt: Date.now(),
        updatedBy: actor,
      });
      await deleteReplacedSecrets(secrets, [saved?.secretEnc], [secretEnc]);
    },

    async delete(provider, updatedBy) {
      const saved = await record(provider);
      await input.backing.put(provider, {
        provider,
        disabled: true,
        updatedAt: Date.now(),
        updatedBy,
      });
      if (saved?.secretEnc) await secrets.delete(saved.secretEnc);
    },

    async statuses(verifyAnthropic = false) {
      return Promise.all(
        MODEL_PROVIDERS.map(async (provider): Promise<ModelCredentialStatus> => {
          const saved = await record(provider);
          const filterLegacy = provider === "anthropic" && !legacyClaudeOAuthEnabled();
          let configured: boolean | undefined;
          if (filterLegacy) {
            if (saved?.disabled) configured = false;
            else if (saved?.legacyClaudeSubscription !== undefined) configured = !saved.legacyClaudeSubscription;
            else if (saved?.secretEnc && !verifyAnthropic) configured = false;
            else
              configured = await resolve(provider, saved).then(Boolean, (error: unknown) => {
                console.warn("[model] Could not read the Anthropic credential for model selection", {
                  reason: credentialReadFailure(error),
                });
                return false;
              });
          }
          if (saved)
            return {
              provider,
              configured: configured ?? !saved.disabled,
              source: "admin",
              updatedAt: saved.updatedAt,
              updatedBy: saved.updatedBy,
            };
          return (configured ?? !!input.fallback?.[provider]?.trim())
            ? { provider, configured: true, source: "environment" }
            : { provider, configured: false, source: "absent" };
        }),
      );
    },

    async availability(verifyAnthropic = false) {
      const configured = new Map(
        (await this.statuses(verifyAnthropic)).map((status) => [status.provider, status.configured]),
      );
      return {
        anthropic: configured.get("anthropic") === true,
        openai: configured.get("openai") === true,
        openrouter: configured.get("openrouter") === true,
      };
    },
  };
}

export interface StoredCustomProvider extends CustomProviderSpec {
  apiKeyEnc?: string;
  disabled?: boolean;
  updatedAt: number;
  updatedBy: string;
}

function customProviderSpec(saved: StoredCustomProvider): CustomProviderSpec {
  return { id: saved.id, name: saved.name, protocol: saved.protocol, baseUrl: saved.baseUrl, models: saved.models };
}

export function createCustomProviderStore(input: {
  backing: DurableMap<StoredCustomProvider>;
  keyMaterial: string | Buffer;
  secrets?: SecretStoreFactory;
  write?: <T>(fn: () => Promise<T>) => Promise<T>;
}) {
  const write = input.write ?? (<T>(fn: () => Promise<T>) => fn());
  const secrets = (input.secrets ?? createEncryptedSecretStore)(
    deriveConnectorKey(input.keyMaterial, "custom-model-providers"),
  );

  return {
    async enabled(): Promise<CustomProviderSpec[]> {
      return (await input.backing.all()).filter((p) => !p.disabled).map(customProviderSpec);
    },

    async statuses() {
      return (await input.backing.all())
        .map((p) => ({
          ...customProviderSpec(p),
          disabled: p.disabled ?? false,
          hasKey: Boolean(p.apiKeyEnc),
          updatedAt: p.updatedAt,
          updatedBy: p.updatedBy,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    async resolveKey(id: string): Promise<string | null> {
      const saved = await input.backing.get(id);
      if (!saved || saved.disabled || !saved.apiKeyEnc) return null;
      const apiKey = await secrets.get(saved.apiKeyEnc);
      validateHeaderValue("apiKey", apiKey);
      return apiKey;
    },

    async upsert(spec: CustomProviderSpec, apiKey: string | undefined, updatedBy: string): Promise<void> {
      return write(async () => {
        validateCustomProviderSpec(spec);
        const actor = updatedBy.trim();
        if (!actor) throw new Error("updatedBy is required");
        const existing = await input.backing.get(spec.id);
        const trimmedKey = apiKey?.trim();
        const live = existing?.disabled ? undefined : existing;
        if (!trimmedKey && live?.apiKeyEnc && (live.baseUrl !== spec.baseUrl || live.protocol !== spec.protocol)) {
          throw new Error("re-enter the API key when changing a custom provider's base URL or protocol");
        }
        const apiKeyEnc = trimmedKey
          ? await secrets.put(`custom-model-providers/${spec.id}`, trimmedKey)
          : live?.apiKeyEnc;
        await input.backing.put(spec.id, {
          ...spec,
          ...(apiKeyEnc ? { apiKeyEnc } : {}),
          disabled: false,
          updatedAt: Date.now(),
          updatedBy: actor,
        });
        await deleteReplacedSecrets(secrets, [live?.apiKeyEnc], [apiKeyEnc]);
      });
    },

    async delete(id: string, updatedBy: string): Promise<boolean> {
      return write(async () => {
        const existing = await input.backing.get(id);
        if (!existing || existing.disabled) return false;
        await input.backing.put(id, {
          ...customProviderSpec(existing),
          disabled: true,
          updatedAt: Date.now(),
          updatedBy,
        });
        if (existing.apiKeyEnc) await secrets.delete(existing.apiKeyEnc);
        return true;
      });
    },
  };
}

export type CustomProviderStore = ReturnType<typeof createCustomProviderStore>;
