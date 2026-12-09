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
  anthropicKeyClassification?: "pending" | "metered" | "subscription";
  updatedAt?: number;
  updatedBy?: string;
}

export interface AnthropicRouteCredential {
  key: string | null;
  preferDirect: boolean;
}

export interface ModelCredentialStore {
  resolve(provider: ModelProvider): Promise<string | null>;
  resolveAnthropicForRoute(): Promise<AnthropicRouteCredential>;
  backfillLegacyAnthropicCredential(): Promise<boolean>;
  set(provider: ModelProvider, apiKey: string, updatedBy: string): Promise<void>;
  delete(provider: ModelProvider, updatedBy: string): Promise<void>;
  statuses(classifyAnthropic?: boolean): Promise<ModelCredentialStatus[]>;
  classifyPendingAnthropic?(): Promise<"metered" | "subscription" | null>;
  availability(classifyAnthropic?: boolean): Promise<ModelProviderAvailability>;
}

function credentialReadFailure(error: unknown): string {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 4; cause = cause.cause, depth++) {
    if (cause instanceof VaultError) return `Vault HTTP ${cause.status}`;
    const code = (cause as Error & { code?: unknown }).code;
    if (
      typeof code === "string" &&
      /^(?:EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_[A-Z_]{1,40}|ERR_OSSL_[A-Z_]{1,40}|ERR_CRYPTO_[A-Z_]{1,40}|UND_ERR_[A-Z_]{1,40})$/.test(
        code,
      )
    )
      return `credential backend error ${code}`;
    if (cause.message === "malformed encrypted secret") return "malformed encrypted credential";
    if (cause.message === "Unsupported state or unable to authenticate data") return "could not decrypt credential";
    if (cause.name === "TimeoutError") return "credential backend timed out";
  }
  return "credential backend read failed";
}

export function createModelCredentialStore(input: {
  backing: DurableMap<StoredModelCredential>;
  keyMaterial: string | Buffer;
  secrets?: SecretStoreFactory;
  fallback?: Partial<Record<ModelProvider, string>>;
  classificationTenant?: () => { id: string };
}): ModelCredentialStore {
  const secrets = (input.secrets ?? createEncryptedSecretStore)(
    deriveConnectorKey(input.keyMaterial, "model-credentials"),
  );

  async function record(provider: ModelProvider): Promise<StoredModelCredential | null> {
    return input.backing.get(provider);
  }

  async function resolve(provider: ModelProvider, saved: StoredModelCredential | null): Promise<string | null> {
    if (saved?.disabled) return null;
    const filterLegacy = provider === "anthropic" && !legacyClaudeOAuthEnabled();
    const secretEnc = saved?.secretEnc;
    if (filterLegacy && secretEnc && saved.legacyClaudeSubscription !== false) return null;
    const key = secretEnc ? await secrets.get(secretEnc) : input.fallback?.[provider]?.trim();
    return (filterLegacy ? usableAnthropicKey(key ?? undefined, false) : key) || null;
  }

  const classifications = new Map<string, ReturnType<typeof classifyCredential>>();

  async function classifyCredential(saved: StoredModelCredential & { secretEnc: string }) {
    const key = await secrets.get(saved.secretEnc).catch((error: unknown) => {
      console.warn("[model] Could not read the stored Anthropic credential for classification", {
        reason: credentialReadFailure(error),
      });
      return null;
    });
    if (key === null) return null;
    try {
      const legacyClaudeSubscription = isClaudeSubscriptionToken(key);
      const current = await input.backing.update("anthropic", (record) =>
        record.secretEnc === saved.secretEnc && record.legacyClaudeSubscription === undefined
          ? { ...record, legacyClaudeSubscription }
          : record,
      );
      return { current, key };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      console.warn("[model] Could not save the Anthropic credential classification", {
        reason:
          typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
            ? `database SQLSTATE ${code}`
            : "database write failed",
      });
      return null;
    }
  }

  function classify(saved: StoredModelCredential | null) {
    if (!saved?.secretEnc || saved.disabled || saved.legacyClaudeSubscription !== undefined)
      return Promise.resolve(null);
    const key = JSON.stringify([input.classificationTenant?.().id, saved.secretEnc]);
    const pending = classifications.get(key);
    if (pending) return pending;
    const check = classifyCredential({ ...saved, secretEnc: saved.secretEnc }).finally(() =>
      classifications.delete(key),
    );
    classifications.set(key, check);
    return check;
  }

  async function resolveAnthropicForRoute(): Promise<AnthropicRouteCredential> {
    const saved = await record("anthropic");
    if (!legacyClaudeOAuthEnabled() && saved?.secretEnc && !saved.disabled) {
      if (saved.legacyClaudeSubscription === undefined) {
        const classified = await classify(saved);
        const current = classified
          ? classified.current
          : await record("anthropic").catch((error: unknown) => {
              console.warn("[model] Could not recheck the stored Anthropic credential", {
                reason: credentialReadFailure(error),
              });
              return saved;
            });
        if (!current || current.disabled || current.legacyClaudeSubscription === true)
          return { key: null, preferDirect: false };
        if (!classified || current.secretEnc !== saved.secretEnc)
          return {
            key: current.legacyClaudeSubscription === false ? await resolve("anthropic", current) : null,
            preferDirect: true,
          };
        return { key: usableAnthropicKey(classified.key, false) ?? null, preferDirect: true };
      }
      if (saved.legacyClaudeSubscription) return { key: null, preferDirect: false };
    }
    const key = await resolve("anthropic", saved);
    if (!saved) return { key, preferDirect: false };
    return { key, preferDirect: !saved.disabled };
  }

  return {
    resolveAnthropicForRoute,
    async classifyPendingAnthropic() {
      if (legacyClaudeOAuthEnabled()) return null;
      const saved = await record("anthropic");
      const classified = await classify(saved);
      const current = classified ? classified.current : saved;
      if (current?.disabled || current?.legacyClaudeSubscription === undefined) return null;
      return current.legacyClaudeSubscription ? "subscription" : "metered";
    },
    async backfillLegacyAnthropicCredential() {
      const saved = await record("anthropic");
      const classified = await classify(saved);
      return !!classified?.current && classified.current.secretEnc === saved?.secretEnc;
    },
    async resolve(provider) {
      return provider === "anthropic"
        ? (await resolveAnthropicForRoute()).key
        : resolve(provider, await record(provider));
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

    async statuses(classifyAnthropic = false) {
      return Promise.all(
        MODEL_PROVIDERS.map(async (provider): Promise<ModelCredentialStatus> => {
          let saved = await record(provider);
          const filterLegacy = provider === "anthropic" && !legacyClaudeOAuthEnabled();
          if (filterLegacy && classifyAnthropic) {
            const classified = await classify(saved);
            if (classified) saved = classified.current;
          }
          let configured: boolean | undefined;
          if (filterLegacy) {
            configured = saved
              ? saved.disabled !== true && saved.legacyClaudeSubscription === false
              : Boolean(usableAnthropicKey(input.fallback?.anthropic?.trim(), false));
          }
          let anthropicKeyClassification: ModelCredentialStatus["anthropicKeyClassification"];
          if (provider === "anthropic" && !saved?.disabled && saved?.secretEnc) {
            if (saved.legacyClaudeSubscription === undefined) anthropicKeyClassification = "pending";
            else anthropicKeyClassification = saved.legacyClaudeSubscription ? "subscription" : "metered";
          }
          if (saved)
            return {
              provider,
              configured: configured ?? !saved.disabled,
              source: "admin",
              ...(anthropicKeyClassification ? { anthropicKeyClassification } : {}),
              updatedAt: saved.updatedAt,
              updatedBy: saved.updatedBy,
            };
          return (configured ?? !!input.fallback?.[provider]?.trim())
            ? { provider, configured: true, source: "environment" }
            : { provider, configured: false, source: "absent" };
        }),
      );
    },

    async availability(classifyAnthropic = false) {
      const configured = new Map((await this.statuses(classifyAnthropic)).map((status) => [status.provider, status]));
      return {
        anthropic: configured.get("anthropic")?.configured === true,
        ...(configured.get("anthropic")?.configured && configured.get("anthropic")?.source === "admin"
          ? { anthropicAdminKey: true as const }
          : {}),
        ...(!legacyClaudeOAuthEnabled() && configured.get("anthropic")?.anthropicKeyClassification === "pending"
          ? { anthropicClassificationPending: true as const }
          : {}),
        openai: configured.get("openai")?.configured === true,
        openrouter: configured.get("openrouter")?.configured === true,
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
