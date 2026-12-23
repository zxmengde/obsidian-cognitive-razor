/** Explicit, model-name-independent capability declarations. */
export interface ModelCapabilities {
  temperature: boolean;
  topP: boolean;
  reasoning: boolean;
  nativeWebSearch: boolean;
  promptCaching: boolean;
  /** OpenAI Responses cache policy. Earlier providers/models should use implicit. */
  promptCacheMode?: "implicit" | "explicit";
  /** Minimum cache lifetime supported by GPT-5.6+ Responses models. */
  promptCacheTtl?: "30m";
  responseContinuation: boolean;
}

export const SERVICE_TIERS = ["standard", "flex", "priority"] as const;
export type ServiceTier = typeof SERVICE_TIERS[number];

export function isServiceTier(value: unknown): value is ServiceTier {
  return (SERVICE_TIERS as readonly unknown[]).includes(value);
}

export interface ModelParameters {
  temperature?: number;
  topP?: number;
  reasoning_effort?: string;
  thinkingLevel?: string;
  thinkingBudget?: number;
  serviceTier?: ServiceTier;
  maxTokens?: number;
  embeddingDimension?: number;
}

/** Immutable provider/model/parameter snapshot captured for one attempt. */
export interface ResolvedTaskConfig {
  providerId: string;
  model: string;
  providerSnapshot?: import("./settings").ProviderConfig;
  capabilities: ModelCapabilities;
  temperature?: number;
  topP?: number;
  reasoningEffort?: string;
  /** Captured configured values for local diagnostics, never sent as wire fields. */
  configuredSampling?: { temperature?: number; topP?: number };
  thinkingLevel?: string;
  thinkingBudget?: number;
  serviceTier?: ServiceTier;
  maxTokens?: number;
  embeddingDimension?: number;
}

/** Missing inherits; null explicitly omits the parameter. */
export type ModelParameterOverrides = { [K in keyof ModelParameters]?: ModelParameters[K] | null };

export const DEFAULT_MODEL_CAPABILITIES: Readonly<ModelCapabilities> = Object.freeze({
  temperature: false, topP: false, reasoning: false,
  nativeWebSearch: false,
  promptCaching: false, responseContinuation: false,
  promptCacheMode: "implicit",
});
