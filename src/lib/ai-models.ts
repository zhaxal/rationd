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
  gemini: "gemini-4-hydrogen",
  openai: "gpt-6.2-sol",
  anthropic: "claude-sonnet-5-5",
  openai_compatible: "",
};

export const PRESET_MODELS: Record<AiProvider, string[]> = {
  gemini: [
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-4-argon",
    "gemini-3.5-flash-lite",
    "gemini-flash-latest",
  ],
  openai: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-luna", "gpt-5.2"],
  anthropic: [
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-opus-5-5",
    "claude-fable-5-2",
  ],
  openai_compatible: [],
};

export function isAiProvider(v: unknown): v is AiProvider {
  return typeof v === "string" && (AI_PROVIDERS as readonly string[]).includes(v);
}

export const FOOD_MUTATING_TOOLS = new Set([
  "log_meal",
  "log_meal_items",
  "log_meals",
  "update_meal",
  "delete_meal",
  "save_product",
  "delete_product",
  "lookup_barcode",
]);

export const WORKOUT_MUTATING_TOOLS = new Set([
  "log_workout",
  "import_workouts",
  "draft_workout_from_previous",
]);

export interface AiMutatedFlags {
  food: boolean;
  workout: boolean;
  goals: boolean;
  weight: boolean;
}

export function getMutatedFlagsForTools(toolNames: Iterable<string>): AiMutatedFlags {
  const mutated: AiMutatedFlags = {
    food: false,
    workout: false,
    goals: false,
    weight: false,
  };
  for (const name of toolNames) {
    if (FOOD_MUTATING_TOOLS.has(name)) mutated.food = true;
    if (WORKOUT_MUTATING_TOOLS.has(name)) mutated.workout = true;
    if (name === "set_goals") mutated.goals = true;
    if (name === "log_weight") mutated.weight = true;
  }
  return mutated;
}
