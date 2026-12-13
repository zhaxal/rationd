export type AiProvider = "gemini" | "openai" | "anthropic" | "openai_compatible";

export const AI_PROVIDERS: readonly AiProvider[] = [
  "gemini",
  "openai",
  "anthropic",
  "openai_compatible",
] as const;

export const PROVIDER_LABELS: Record<AiProvider, string> = {
  gemini: "Google Gemini",
  openai: "OpenAI",
  anthropic: "Anthropic",
  openai_compatible: "OpenAI-compatible",
};

export const DEFAULT_MODELS: Record<AiProvider, string> = {
  gemini: "gemini-flash-latest",
  openai: "gpt-5",
  anthropic: "claude-sonnet-5-5",
  openai_compatible: "",
};

export const PRESET_MODELS: Record<AiProvider, string[]> = {
  gemini: [
    "gemini-flash-latest",
    "gemini-3-flash-preview",
    "gemini-3.1-pro-preview",
    "gemini-3.1-flash-lite-preview",
    "gemini-2.5-flash",
    "gemini-2.5-pro",
  ],
  openai: ["gpt-5.2", "gpt-5", "gpt-5-mini", "gpt-4.1-mini"],
  anthropic: [
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-opus-5-5",
    "claude-sonnet-4-6",
  ],
  openai_compatible: [],
};

export function isAiProvider(v: unknown): v is AiProvider {
  return typeof v === "string" && (AI_PROVIDERS as readonly string[]).includes(v);
}
