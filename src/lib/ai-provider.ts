import net from "node:net";
import {
  AI_PROVIDERS,
  DEFAULT_MODELS,
  isAiProvider,
  PRESET_MODELS,
  type AiProvider,
} from "./ai-models";
import {
  callTool,
  readResource,
  SERVER_INSTRUCTIONS,
  ToolError,
  TOOLS,
  type McpUser,
} from "./mcp";
import { todayInTz } from "./time";

export { AI_PROVIDERS, DEFAULT_MODELS, isAiProvider, PRESET_MODELS, type AiProvider };

export interface AiChatImage {
  mimeType: string;
  data: string; // raw base64 (without data: prefix)
}

export interface AiChatMessage {
  role: "user" | "assistant";
  text: string;
  images?: AiChatImage[];
}

export interface AiToolCallSummary {
  name: string;
  ok: boolean;
  summary: string;
}

export interface AiMutatedFlags {
  food: boolean;
  workout: boolean;
  goals: boolean;
  weight: boolean;
}

export interface AiChatConfig {
  provider: AiProvider;
  model: string;
  baseUrl: string | null;
  apiKey: string;
}

export interface AiChatResult {
  reply: string;
  toolCalls: AiToolCallSummary[];
  mutated: AiMutatedFlags;
}

export class AiConfigError extends Error {
  status = 422;
  constructor(message: string) {
    super(message);
    this.name = "AiConfigError";
  }
}

export class AiProviderError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = "AiProviderError";
    this.status = status;
  }
}

const REQUEST_TIMEOUT_MS = 45_000;
const MAX_TOOL_ROUNDS = 8;

const FOOD_MUTATING_TOOLS = new Set([
  "log_meal",
  "log_meal_items",
  "log_meals",
  "update_meal",
  "delete_meal",
  "save_product",
  "delete_product",
  "lookup_barcode",
]);

const WORKOUT_MUTATING_TOOLS = new Set([
  "log_workout",
  "import_workouts",
  "draft_workout_from_previous",
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedHost(rawHost: string, isProd: boolean): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;

  if (host === "localhost" || host.endsWith(".localhost")) {
    return isProd;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    if ((host === "127.0.0.1" || host.startsWith("127.")) && !isProd) {
      return false;
    }
    return isPrivateIpv4(host);
  }
  if (ipVersion === 6) {
    if (host === "::1") return isProd;
    if (host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) {
      return true;
    }
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (mapped) return isPrivateIpv4(mapped[1]);
    return false;
  }

  return false;
}

export function validateBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AiConfigError("Base URL is required for OpenAI-compatible providers");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiConfigError("Base URL must be a valid URL");
  }

  const isProd = process.env.NODE_ENV === "production";
  const hostLower = parsed.hostname.toLowerCase();
  const isLocalDev = !isProd && (hostLower === "localhost" || hostLower === "127.0.0.1");

  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalDev)) {
    throw new AiConfigError("Base URL must use https://");
  }
  if (parsed.username || parsed.password) {
    throw new AiConfigError("Base URL must not contain embedded credentials");
  }
  if (isBlockedHost(parsed.hostname, isProd)) {
    throw new AiConfigError("Base URL points to a disallowed or private host");
  }

  return parsed.toString().replace(/\/+$/, "");
}

const ALLOWED_SCHEMA_KEYS = new Set([
  "type",
  "description",
  "enum",
  "properties",
  "required",
  "items",
  "nullable",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
]);

export function sanitizeSchemaForGemini(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(src)) {
    if (key === "additionalProperties" || key === "$schema" || key === "default") {
      continue;
    }
    if (!ALLOWED_SCHEMA_KEYS.has(key)) {
      continue;
    }
    if (key === "type" && Array.isArray(val)) {
      const nonNull = val.filter((t) => t !== "null");
      if (nonNull.length > 0 && typeof nonNull[0] === "string") {
        out.type = nonNull[0];
      }
      if (val.includes("null")) {
        out.nullable = true;
      }
      continue;
    }
    if (key === "enum" && Array.isArray(val)) {
      const filtered = val.filter((v) => v !== null);
      if (val.includes(null)) out.nullable = true;
      out.enum = filtered;
      continue;
    }
    if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
      const props: Record<string, unknown> = {};
      for (const [pKey, pVal] of Object.entries(val as Record<string, unknown>)) {
        props[pKey] = sanitizeSchemaForGemini(pVal);
      }
      out.properties = props;
      continue;
    }
    if (key === "items" && val && typeof val === "object") {
      out.items = sanitizeSchemaForGemini(val);
      continue;
    }
    out[key] = val;
  }

  return out;
}

export const WEB_SEARCH_TOOL = {
  name: "web_search",
  description:
    "Search the web for published nutrition facts, restaurant menus, or packaged food macros (e.g. from receipts, chain restaurants, or cafes).",
  inputSchema: {
    type: "object",
    required: ["query"],
    properties: {
      query: {
        type: "string",
        description: "Food, restaurant item, or brand + nutrition query",
      },
    },
  },
} as const;

const ALL_TOOLS = [...TOOLS, WEB_SEARCH_TOOL];

function sanitizeErrorText(text: string, apiKey: string): string {
  const clean = apiKey ? text.split(apiKey).join("[REDACTED]") : text;
  return clean.slice(0, 300);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  apiKey: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new AiProviderError("AI provider request timed out", 504);
    }
    throw new AiProviderError(
      sanitizeErrorText(
        err instanceof Error ? `AI provider request failed: ${err.message}` : "AI provider request failed",
        apiKey,
      ),
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function parseProviderError(res: Response, providerLabel: string, apiKey: string): Promise<never> {
  let detail = "";
  try {
    const raw = await res.text();
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
      if (typeof parsed.error === "string") detail = parsed.error;
      else if (parsed.error?.message) detail = parsed.error.message;
      else if (parsed.message) detail = parsed.message;
      else detail = raw;
    } catch {
      detail = raw;
    }
  } catch {
    detail = res.statusText;
  }

  const safeDetail = sanitizeErrorText(detail || res.statusText || "Request failed", apiKey);
  const status =
    res.status === 401 || res.status === 403
      ? 401
      : res.status === 429
        ? 429
        : res.status >= 400 && res.status < 500
          ? 400
          : 502;
  throw new AiProviderError(`${providerLabel} error (${res.status}): ${safeDetail}`, status);
}

async function fallbackOpenFoodFactsSearch(query: string): Promise<string> {
  const url =
    "https://world.openfoodfacts.org/cgi/search.pl?" +
    new URLSearchParams({
      search_terms: query.slice(0, 200),
      search_simple: "1",
      action: "process",
      json: "1",
      page_size: "5",
      fields: "product_name,brands,serving_size,nutriments",
    }).toString();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "DietTracker/1.0 (self-hosted personal app)" },
      signal: controller.signal,
    });
    if (!res.ok) {
      return "Live web search is unavailable for this provider and OpenFoodFacts returned no results.";
    }
    const data = (await res.json()) as {
      products?: Array<{
        product_name?: string;
        brands?: string;
        serving_size?: string;
        nutriments?: Record<string, number | string | undefined>;
      }>;
    };
    const items = (data.products ?? [])
      .filter((p) => p.product_name)
      .slice(0, 5)
      .map((p) => {
        const n = p.nutriments ?? {};
        const kcal = n["energy-kcal_100g"] ?? "?";
        const prot = n["proteins_100g"] ?? "?";
        const carbs = n["carbohydrates_100g"] ?? "?";
        const fat = n["fat_100g"] ?? "?";
        return `• ${p.product_name}${p.brands ? ` (${p.brands})` : ""}${p.serving_size ? ` [serving: ${p.serving_size}]` : ""} — per 100g: ${kcal} kcal, P ${prot}g, C ${carbs}g, F ${fat}g`;
      });
    if (items.length === 0) {
      return `No matches found on OpenFoodFacts for "${query}", and live web search is unavailable for this provider.`;
    }
    return `OpenFoodFacts matches for "${query}" (live web search unavailable):\n${items.join("\n")}`;
  } catch {
    return "Live web search is unavailable and OpenFoodFacts lookup failed.";
  } finally {
    clearTimeout(timer);
  }
}

export async function executeWebSearch(query: string, config: AiChatConfig): Promise<string> {
  const cleanQuery = query.trim().slice(0, 300);
  if (!cleanQuery) return "Empty search query.";
  const prompt = `Find published nutrition facts and macros (calories, protein, carbs, fat, fiber, sugar, sodium, serving size) for: ${cleanQuery}`;

  try {
    if (config.provider === "gemini") {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`;
      const res = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": config.apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            tools: [{ google_search: {} }],
          }),
        },
        config.apiKey,
      );
      if (res.ok) {
        const data = (await res.json()) as {
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
            groundingMetadata?: {
              groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
            };
          }>;
        };
        const cand = data.candidates?.[0];
        const text = (cand?.content?.parts ?? [])
          .map((p) => p.text)
          .filter(Boolean)
          .join("\n")
          .trim();
        const sources = (cand?.groundingMetadata?.groundingChunks ?? [])
          .map((c) => c.web)
          .filter((w): w is { uri?: string; title?: string } => Boolean(w?.uri))
          .slice(0, 4)
          .map((w) => `- ${w.title || w.uri}: ${w.uri}`);
        if (text) {
          return sources.length > 0 ? `${text}\n\nSources:\n${sources.join("\n")}` : text;
        }
      }
    } else if (config.provider === "openai") {
      const res = await fetchWithTimeout(
        "https://api.openai.com/v1/responses",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify({
            model: config.model,
            tools: [{ type: "web_search_preview" }],
            input: prompt,
          }),
        },
        config.apiKey,
      );
      if (res.ok) {
        const data = (await res.json()) as {
          output_text?: string;
          output?: Array<{
            type?: string;
            content?: Array<{ type?: string; text?: string }>;
          }>;
        };
        const text =
          data.output_text?.trim() ||
          (data.output ?? [])
            .flatMap((o) => o.content ?? [])
            .map((c) => c.text)
            .filter(Boolean)
            .join("\n")
            .trim();
        if (text) return text;
      }
    } else if (config.provider === "anthropic") {
      const res = await fetchWithTimeout(
        "https://api.anthropic.com/v1/messages",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": config.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: config.model,
            max_tokens: 1024,
            tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }],
            messages: [{ role: "user", content: prompt }],
          }),
        },
        config.apiKey,
      );
      if (res.ok) {
        const data = (await res.json()) as {
          content?: Array<{ type?: string; text?: string }>;
        };
        const text = (data.content ?? [])
          .filter((b) => b.type === "text" && b.text)
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (text) return text;
      }
    }
  } catch {
    // Fall through to OpenFoodFacts fallback
  }

  return fallbackOpenFoodFactsSearch(cleanQuery);
}

function localTimeAndDefaultMeal(timezone: string): {
  localTime: string;
  defaultMealType: "breakfast" | "lunch" | "dinner" | "snack";
} {
  let localTime: string;
  try {
    localTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());
  } catch {
    localTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());
  }
  const parsedHour = Number.parseInt(localTime.split(":")[0] ?? "12", 10);
  const hour = Number.isNaN(parsedHour) ? 12 : parsedHour % 24;
  const defaultMealType =
    hour < 10 ? "breakfast" : hour < 15 ? "lunch" : hour < 21 ? "dinner" : "snack";
  return { localTime, defaultMealType };
}

async function buildSystemPrompt(user: McpUser, currentDate?: string): Promise<string> {
  const activeDate = currentDate || todayInTz(user.timezone);
  const { localTime, defaultMealType } = localTimeAndDefaultMeal(user.timezone);
  const [summaryRes, goalsRes] = await Promise.all([
    readResource("diet://today/summary", user).catch(() => null),
    readResource("diet://user/goals", user).catch(() => null),
  ]);

  return [
    SERVER_INSTRUCTIONS,
    "",
    "IN-APP ASSISTANT CONTEXT:",
    `- Active date in app: ${activeDate}`,
    `- Today in user's timezone (${user.timezone}): ${todayInTz(user.timezone)}`,
    `- Current local time in user's timezone: ${localTime} (default mealType if unspecified: ${defaultMealType})`,
    `- Preferred weight unit: ${user.weightUnit}`,
    summaryRes ? `- Live today summary JSON: ${summaryRes.text}` : "",
    goalsRes ? `- Live user goals JSON: ${goalsRes.text}` : "",
    "",
    "HOW TO HANDLE PHOTOS & REQUESTS:",
    "1. Natural-language whole-food / home-cooked meal logs (e.g., 'log 200g of chicken breast air fried', 'log two boiled eggs'): log immediately with 'log_meal' (or 'log_meal_items' for multiple items) using standard nutrition values (accounting for preparation method such as air-fried, boiled, grilled, or raw vs cooked) without asking unnecessary follow-up questions. Infer 'mealType' from the current local time if unspecified, pass 'quantity' and 'quantityUnit' when weight or volume is given, and briefly state the estimated macros in your confirmation.",
    "2. Nutrition label / macro table photo: read exact values per 100g/100ml or per serving, call 'save_product' first (including brand, barcode, serving size if shown), then call 'log_meal' with the productId if the user ate some.",
    "3. Receipt or restaurant/food-chain item name: call 'web_search' to look up published nutrition facts online before logging the meal with 'log_meal' or 'log_meal_items'.",
    "4. Food photo with a reference item (e.g., fork, hand, coin, bottle): estimate portion weight transparently, state your assumptions briefly, and log via 'log_meal' or 'log_meal_items'.",
    "5. Progressive-overload workout setup (e.g., 'create today's Upper Day with previous weights in comments'): call 'draft_workout_from_previous' directly — it saves the session to the Workout tab with // prev comments so the user can log sets live.",
    "6. Be concise, accurate, and confirm exactly what was saved or logged.",
  ]
    .filter(Boolean)
    .join("\n");
}

async function executeToolCall(
  name: string,
  args: Record<string, unknown>,
  user: McpUser,
  config: AiChatConfig,
  toolCalls: AiToolCallSummary[],
  mutated: AiMutatedFlags,
): Promise<{ ok: boolean; output: string }> {
  try {
    const output =
      name === "web_search"
        ? await executeWebSearch(typeof args.query === "string" ? args.query : "", config)
        : await callTool(name, args, user);

    toolCalls.push({
      name,
      ok: true,
      summary: output.split("\n")[0]?.slice(0, 120) || "Done",
    });

    if (FOOD_MUTATING_TOOLS.has(name)) mutated.food = true;
    if (WORKOUT_MUTATING_TOOLS.has(name)) mutated.workout = true;
    if (name === "set_goals") mutated.goals = true;
    if (name === "log_weight") mutated.weight = true;

    return { ok: true, output };
  } catch (err) {
    const msg = err instanceof ToolError ? err.message : "Tool execution failed";
    toolCalls.push({ name, ok: false, summary: msg.slice(0, 120) });
    return { ok: false, output: `Error: ${msg}` };
  }
}

async function runGeminiChat(
  systemPrompt: string,
  messages: AiChatMessage[],
  user: McpUser,
  config: AiChatConfig,
  toolCalls: AiToolCallSummary[],
  mutated: AiMutatedFlags,
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`;

  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> =
    messages.map((m) => {
      const parts: Array<Record<string, unknown>> = [];
      if (m.text.trim()) parts.push({ text: m.text });
      for (const img of m.images ?? []) {
        parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
      }
      if (parts.length === 0) parts.push({ text: "(image)" });
      return { role: m.role === "assistant" ? "model" : "user", parts };
    });

  const functionDeclarations = ALL_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: sanitizeSchemaForGemini(t.inputSchema),
  }));

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": config.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          tools: [{ functionDeclarations }],
        }),
      },
      config.apiKey,
    );

    if (!res.ok) {
      await parseProviderError(res, "Gemini", config.apiKey);
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          role?: string;
          parts?: Array<{
            text?: string;
            thought?: boolean;
            thoughtSignature?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const fnCalls = parts.filter((p) => Boolean(p.functionCall?.name));

    if (fnCalls.length === 0) {
      const reply = parts
        .filter((p) => !p.thought && typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim();
      return reply || "Done.";
    }

    // Preserve thoughtSignature and exact model parts in history
    contents.push({
      role: "model",
      parts: parts.map((p) => {
        const cloned: Record<string, unknown> = {};
        if (p.text !== undefined) cloned.text = p.text;
        if (p.thought !== undefined) cloned.thought = p.thought;
        if (p.thoughtSignature !== undefined) cloned.thoughtSignature = p.thoughtSignature;
        if (p.functionCall !== undefined) cloned.functionCall = p.functionCall;
        return cloned;
      }),
    });

    const responseParts: Array<Record<string, unknown>> = [];
    for (const part of fnCalls) {
      const fc = part.functionCall!;
      const resTool = await executeToolCall(
        fc.name,
        fc.args && typeof fc.args === "object" ? fc.args : {},
        user,
        config,
        toolCalls,
        mutated,
      );
      responseParts.push({
        functionResponse: {
          name: fc.name,
          response: { result: resTool.output },
        },
      });
    }
    contents.push({ role: "user", parts: responseParts });
  }

  return "Reached maximum tool steps. Please check your Food or Workout tab for updates.";
}

async function runOpenAiChat(
  systemPrompt: string,
  messages: AiChatMessage[],
  user: McpUser,
  config: AiChatConfig,
  toolCalls: AiToolCallSummary[],
  mutated: AiMutatedFlags,
): Promise<string> {
  const base = config.baseUrl ? validateBaseUrl(config.baseUrl) : "https://api.openai.com/v1";
  const url = `${base}/chat/completions`;

  const chatMessages: Array<Record<string, unknown>> = [
    { role: "system", content: systemPrompt },
    ...messages.map((m) => {
      if (m.role === "assistant" || !m.images || m.images.length === 0) {
        return { role: m.role, content: m.text };
      }
      const content: Array<Record<string, unknown>> = [];
      if (m.text.trim()) content.push({ type: "text", text: m.text });
      for (const img of m.images) {
        content.push({
          type: "image_url",
          image_url: { url: `data:${img.mimeType};base64,${img.data}` },
        });
      }
      return { role: "user", content };
    }),
  ];

  const tools = ALL_TOOLS.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          messages: chatMessages,
          tools,
        }),
      },
      config.apiKey,
    );

    if (!res.ok) {
      await parseProviderError(
        res,
        config.provider === "openai" ? "OpenAI" : "Provider",
        config.apiKey,
      );
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          role?: string;
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    const calls = msg?.tool_calls ?? [];

    if (calls.length === 0) {
      return msg?.content?.trim() || "Done.";
    }

    chatMessages.push({
      role: "assistant",
      content: msg?.content ?? null,
      tool_calls: calls,
    });

    for (const tc of calls) {
      const fnName = tc.function?.name || "";
      let parsedArgs: Record<string, unknown> = {};
      if (tc.function?.arguments) {
        try {
          const parsed = JSON.parse(tc.function.arguments);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedArgs = parsed as Record<string, unknown>;
          }
        } catch {
          parsedArgs = {};
        }
      }
      const resTool = await executeToolCall(fnName, parsedArgs, user, config, toolCalls, mutated);
      chatMessages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: resTool.output,
      });
    }
  }

  return "Reached maximum tool steps. Please check your Food or Workout tab for updates.";
}

async function runAnthropicChat(
  systemPrompt: string,
  messages: AiChatMessage[],
  user: McpUser,
  config: AiChatConfig,
  toolCalls: AiToolCallSummary[],
  mutated: AiMutatedFlags,
): Promise<string> {
  const url = "https://api.anthropic.com/v1/messages";

  const anthMessages: Array<{ role: "user" | "assistant"; content: unknown }> = messages.map((m) => {
    if (m.role === "assistant" || !m.images || m.images.length === 0) {
      return { role: m.role, content: m.text || "(empty)" };
    }
    const blocks: Array<Record<string, unknown>> = [];
    for (const img of m.images) {
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: img.mimeType, data: img.data },
      });
    }
    if (m.text.trim()) blocks.push({ type: "text", text: m.text });
    return { role: "user", content: blocks };
  });

  const tools = ALL_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: config.model,
          max_tokens: 2048,
          system: systemPrompt,
          messages: anthMessages,
          tools,
        }),
      },
      config.apiKey,
    );

    if (!res.ok) {
      await parseProviderError(res, "Anthropic", config.apiKey);
    }

    const data = (await res.json()) as {
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
    };

    const blocks = data.content ?? [];
    const toolUses = blocks.filter((b) => b.type === "tool_use" && b.name && b.id);

    if (toolUses.length === 0) {
      const reply = blocks
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n")
        .trim();
      return reply || "Done.";
    }

    anthMessages.push({ role: "assistant", content: blocks });

    const toolResults: Array<Record<string, unknown>> = [];
    for (const tu of toolUses) {
      const resTool = await executeToolCall(
        tu.name!,
        tu.input && typeof tu.input === "object" ? tu.input : {},
        user,
        config,
        toolCalls,
        mutated,
      );
      toolResults.push({
        type: "tool_result",
        tool_use_id: tu.id!,
        content: resTool.output,
        is_error: !resTool.ok,
      });
    }
    anthMessages.push({ role: "user", content: toolResults });
  }

  return "Reached maximum tool steps. Please check your Food or Workout tab for updates.";
}

export async function runAiChat(params: {
  user: McpUser;
  config: AiChatConfig;
  messages: AiChatMessage[];
  currentDate?: string;
}): Promise<AiChatResult> {
  const { user, config, messages, currentDate } = params;
  const systemPrompt = await buildSystemPrompt(user, currentDate);
  const toolCalls: AiToolCallSummary[] = [];
  const mutated: AiMutatedFlags = {
    food: false,
    workout: false,
    goals: false,
    weight: false,
  };

  let reply: string;
  if (config.provider === "gemini") {
    reply = await runGeminiChat(systemPrompt, messages, user, config, toolCalls, mutated);
  } else if (config.provider === "anthropic") {
    reply = await runAnthropicChat(systemPrompt, messages, user, config, toolCalls, mutated);
  } else {
    reply = await runOpenAiChat(systemPrompt, messages, user, config, toolCalls, mutated);
  }

  return { reply, toolCalls, mutated };
}

const OPENAI_NON_CHAT_RE =
  /(embedding|whisper|tts-|dall-e|moderation|audio|realtime|transcribe|sora|babbage|davinci)/i;

function extractModelVersion(id: string): [number, number] {
  const m = /(?:^|[-/])(\d+)(?:\.(\d+)|-(\d+))?/.exec(id);
  if (!m) return [0, 0];
  const major = Number.parseInt(m[1], 10);
  const minor = m[2] ? Number.parseInt(m[2], 10) : m[3] ? Number.parseInt(m[3], 10) : 0;
  return [Number.isNaN(major) ? 0 : major, Number.isNaN(minor) ? 0 : minor];
}

function compareModelsNewestFirst(a: string, b: string, preferredPrefix?: string): number {
  if (preferredPrefix) {
    const aPref = a.startsWith(preferredPrefix) ? 0 : 1;
    const bPref = b.startsWith(preferredPrefix) ? 0 : 1;
    if (aPref !== bPref) return aPref - bPref;
  }
  const [aMaj, aMin] = extractModelVersion(a);
  const [bMaj, bMin] = extractModelVersion(b);
  if (bMaj !== aMaj) return bMaj - aMaj;
  if (bMin !== aMin) return bMin - aMin;
  return a.localeCompare(b);
}

export async function listProviderModels(config: {
  provider: AiProvider;
  apiKey: string;
  baseUrl: string | null;
}): Promise<string[]> {
  if (config.provider === "gemini") {
    const res = await fetchWithTimeout(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
      {
        method: "GET",
        headers: {
          "x-goog-api-key": config.apiKey,
        },
      },
      config.apiKey,
    );
    if (!res.ok) {
      await parseProviderError(res, "Gemini", config.apiKey);
    }
    const data = (await res.json()) as {
      models?: Array<{
        name?: string;
        supportedGenerationMethods?: string[];
      }>;
    };
    const ids = new Set<string>();
    for (const m of data.models ?? []) {
      if (!m.name) continue;
      if (
        Array.isArray(m.supportedGenerationMethods) &&
        !m.supportedGenerationMethods.includes("generateContent")
      ) {
        continue;
      }
      ids.add(m.name.replace(/^models\//, ""));
    }
    return [...ids].sort((a, b) => compareModelsNewestFirst(a, b, "gemini-"));
  }

  if (config.provider === "anthropic") {
    const res = await fetchWithTimeout(
      "https://api.anthropic.com/v1/models?limit=100",
      {
        method: "GET",
        headers: {
          "x-api-key": config.apiKey,
          "anthropic-version": "2023-06-01",
        },
      },
      config.apiKey,
    );
    if (!res.ok) {
      await parseProviderError(res, "Anthropic", config.apiKey);
    }
    const data = (await res.json()) as {
      data?: Array<{ id?: string }>;
    };
    const ids = new Set<string>();
    for (const m of data.data ?? []) {
      if (m.id) ids.add(m.id);
    }
    return [...ids];
  }

  const base = config.baseUrl ? validateBaseUrl(config.baseUrl) : "https://api.openai.com/v1";
  const res = await fetchWithTimeout(
    `${base}/models`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
      },
    },
    config.apiKey,
  );
  if (!res.ok) {
    await parseProviderError(
      res,
      config.provider === "openai" ? "OpenAI" : "Provider",
      config.apiKey,
    );
  }
  const data = (await res.json()) as {
    data?: Array<{ id?: string }>;
  };
  const ids = new Set<string>();
  for (const m of data.data ?? []) {
    if (!m.id) continue;
    if (config.provider === "openai" && OPENAI_NON_CHAT_RE.test(m.id)) {
      continue;
    }
    ids.add(m.id);
  }
  return [...ids].sort((a, b) =>
    compareModelsNewestFirst(a, b, config.provider === "openai" ? "gpt-" : undefined),
  );
}
