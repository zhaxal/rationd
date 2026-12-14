import dns from "node:dns";
import net from "node:net";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  convertToModelMessages,
  isStepCount,
  jsonSchema,
  streamText,
  tool,
  toUIMessageStream,
  type JSONSchema7,
  type LanguageModel,
  type ToolSet,
  type UIMessage,
  type UIMessageStreamOptions,
} from "ai";
import {
  AI_PROVIDERS,
  DEFAULT_MODELS,
  isAiProvider,
  PRESET_MODELS,
  type AiMutatedFlags,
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

export { AI_PROVIDERS, DEFAULT_MODELS, isAiProvider, PRESET_MODELS, type AiMutatedFlags, type AiProvider };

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

const REQUEST_TIMEOUT_MS = 25_000;
const TOTAL_STREAM_TIMEOUT_MS = 52_000;
const WEB_SEARCH_TIMEOUT_MS = 15_000;
const MAX_TOOL_ROUNDS = 8;
const NATIVE_FETCH = globalThis.fetch;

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
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

function expandIpv6Hextets(ip: string): number[] | null {
  const withoutZone = ip.split("%")[0].toLowerCase();
  const [headStr, tailStr, ...extra] = withoutZone.split("::");
  if (extra.length > 0) return null;

  const parseSegment = (seg: string): number[] | null => {
    if (!seg) return [];
    const tokens = seg.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = tok.split(".").map((n) => Number.parseInt(n, 10));
        if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
          return null;
        }
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const head = parseSegment(headStr);
  const tail = tailStr !== undefined ? parseSegment(tailStr) : [];
  if (!head || !tail) return null;

  if (tailStr === undefined) {
    return head.length === 8 ? head : null;
  }
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function embeddedIpv4FromHextets(h: number[]): string | null {
  const v4 = (hi: number, lo: number) =>
    `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;

  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    (h[5] === 0xffff || h[5] === 0)
  ) {
    return v4(h[6], h[7]);
  }
  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] <= 1 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return v4(h[6], h[7]);
  }
  // 6to4 2002::/16
  if (h[0] === 0x2002) {
    return v4(h[1], h[2]);
  }
  return null;
}

export function isBlockedHost(rawHost: string, isProd: boolean): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!host) return true;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa")
  ) {
    if ((host === "localhost" || host.endsWith(".localhost")) && !isProd) {
      return false;
    }
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    if ((host === "127.0.0.1" || host.startsWith("127.")) && !isProd) {
      return false;
    }
    return isPrivateIpv4(host);
  }
  if (ipVersion === 6) {
    const hextets = expandIpv6Hextets(host);
    if (!hextets) return true;
    const isAllZero = hextets.every((v) => v === 0);
    if (isAllZero) return true; // ::
    const isLoopback = hextets.slice(0, 7).every((v) => v === 0) && hextets[7] === 1;
    if (isLoopback) return isProd;
    // Unique local fc00::/7
    if ((hextets[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((hextets[0] & 0xffc0) === 0xfe80) return true;
    // Multicast ff00::/8
    if ((hextets[0] & 0xff00) === 0xff00) return true;

    const embedded = embeddedIpv4FromHextets(hextets);
    if (embedded) {
      return isPrivateIpv4(embedded);
    }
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

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = (hostname, options) => dns.promises.lookup(hostname, options);

export async function assertSafeResolvedHost(
  urlStr: string,
  lookupFn: DnsLookupFn = defaultDnsLookup,
): Promise<void> {
  const isProd = process.env.NODE_ENV === "production";
  const parsed = new URL(urlStr);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isBlockedHost(host, isProd)) {
    throw new AiConfigError("Base URL points to a disallowed or private host");
  }
  if (net.isIP(host) !== 0) return;

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(host, { all: true });
  } catch {
    throw new AiProviderError("Could not resolve provider hostname", 502);
  }
  if (!records || records.length === 0) {
    throw new AiProviderError("Could not resolve provider hostname", 502);
  }
  for (const r of records) {
    if (isBlockedHost(r.address, isProd)) {
      throw new AiConfigError("Provider hostname resolved to a disallowed or private IP");
    }
  }
}

function createSsrfSafeFetch(): typeof fetch {
  return async (input, init) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    validateBaseUrl(urlStr);
    // Avoid failing DNS resolution when offline unit tests monkeypatch globalThis.fetch.
    if (globalThis.fetch === NATIVE_FETCH) {
      await assertSafeResolvedHost(urlStr);
    }
    return fetch(input, { ...init, redirect: "error" });
  };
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

export interface AiChatConfig {
  provider: AiProvider;
  model: string;
  baseUrl: string | null;
  apiKey: string;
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

export function sanitizeErrorText(text: string, apiKey: string): string {
  const withoutSecret = apiKey ? text.split(apiKey).join("[REDACTED]") : text;
  const withoutHtml = withoutSecret.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return withoutHtml.slice(0, 180);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  apiKey: string,
  opts?: { timeoutMs?: number; ssrfSafe?: boolean },
): Promise<Response> {
  const controller = new AbortController();
  const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (opts?.ssrfSafe) {
      validateBaseUrl(url);
      if (globalThis.fetch === NATIVE_FETCH) {
        await assertSafeResolvedHost(url);
      }
    }
    return await fetch(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof AiConfigError || err instanceof AiProviderError) {
      throw err;
    }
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
      redirect: "error",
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
  } catch (err) {
    console.warn("[ai-provider] OpenFoodFacts search fallback failed:", err instanceof Error ? err.message : err);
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
        { timeoutMs: WEB_SEARCH_TIMEOUT_MS },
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
      } else {
        console.warn(`[ai-provider] Gemini web search HTTP ${res.status}`);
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
        { timeoutMs: WEB_SEARCH_TIMEOUT_MS },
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
      } else {
        console.warn(`[ai-provider] OpenAI web search HTTP ${res.status}`);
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
        { timeoutMs: WEB_SEARCH_TIMEOUT_MS },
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
      } else {
        console.warn(`[ai-provider] Anthropic web search HTTP ${res.status}`);
      }
    }
  } catch (err) {
    console.warn("[ai-provider] Native web search error, falling back to OpenFoodFacts:", err instanceof Error ? err.message : err);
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
  const today = todayInTz(user.timezone);
  const activeDate = currentDate || today;
  const { localTime, defaultMealType } = localTimeAndDefaultMeal(user.timezone);
  const summaryUri =
    activeDate !== today ? `diet://date/${activeDate}/summary` : "diet://today/summary";
  const [summaryRes, goalsRes] = await Promise.all([
    readResource(summaryUri, user).catch(() => null),
    readResource("diet://user/goals", user).catch(() => null),
  ]);

  const dateHint =
    activeDate !== today
      ? `IMPORTANT: The user is currently viewing ${activeDate} (not today ${today}). When logging meals or drafting/logging workouts without another explicit date in the prompt, pass \`consumedAt: "${activeDate}"\` (or \`date: "${activeDate}"\`).`
      : `If the user asks to log for today, you may omit \`consumedAt\` or pass "${today}".`;

  return [
    SERVER_INSTRUCTIONS,
    "",
    "IN-APP ASSISTANT CONTEXT:",
    `- Active date in app: ${activeDate}`,
    `- Today in user's timezone (${user.timezone}): ${today}`,
    `- Current local time in user's timezone: ${localTime} (default mealType if unspecified: ${defaultMealType})`,
    `- Preferred weight unit: ${user.weightUnit}`,
    `- ${dateHint}`,
    summaryRes ? `- Live active-date summary JSON (${activeDate}): ${summaryRes.text}` : "",
    goalsRes ? `- Live user goals JSON: ${goalsRes.text}` : "",
    "",
    "HOW TO HANDLE PHOTOS & REQUESTS:",
    "1. Natural-language whole-food / home-cooked meal logs (e.g., 'log 200g of chicken breast air fried', 'log two boiled eggs'): log immediately with 'log_meal' (or 'log_meal_items' for multiple items) using standard nutrition values (accounting for preparation method such as air-fried, boiled, grilled, or raw vs cooked) without asking unnecessary follow-up questions. Infer 'mealType' from the current local time if unspecified, pass 'quantity' and 'unit' (one of g, oz, ml, fl_oz, serving) when weight or volume is given, and briefly state the estimated macros in your confirmation.",
    "2. Nutrition label / macro table photo: read exact values per 100g/100ml or per serving, call 'save_product' first (including brand, barcode, serving size if shown), then call 'log_meal' with the productId if the user ate some.",
    "3. Receipt or restaurant/food-chain item name: call 'web_search' to look up published nutrition facts online before logging the meal with 'log_meal' or 'log_meal_items'.",
    "4. Food photo with a reference item (e.g., fork, hand, coin, bottle): estimate portion weight transparently, state your assumptions briefly, and log via 'log_meal' or 'log_meal_items'.",
    "5. Progressive-overload workout setup (e.g., 'create today's Upper Day with previous weights in comments'): call 'draft_workout_from_previous' directly — it saves the session to the Workout tab with // prev comments so the user can log sets live.",
    "6. Be concise, accurate, and confirm exactly what was saved or logged.",
  ]
    .filter(Boolean)
    .join("\n");
}

function createLanguageModel(config: AiChatConfig): LanguageModel {
  if (config.provider === "gemini") {
    const google = createGoogleGenerativeAI({ apiKey: config.apiKey });
    return google(config.model);
  }
  if (config.provider === "anthropic") {
    const anthropic = createAnthropic({ apiKey: config.apiKey });
    return anthropic(config.model);
  }
  if (config.provider === "openai") {
    const openai = createOpenAI({ apiKey: config.apiKey });
    return openai(config.model);
  }
  const baseURL = validateBaseUrl(config.baseUrl ?? "");
  const custom = createOpenAICompatible({
    name: "custom",
    baseURL,
    apiKey: config.apiKey,
    fetch: createSsrfSafeFetch(),
  });
  return custom.chatModel(config.model);
}

function buildAiTools(
  user: McpUser,
  config: AiChatConfig,
  callbacks?: {
    onBeforeToolExecute?: (toolName: string) => Promise<void>;
    onToolSucceeded?: (toolName: string) => void;
  },
): ToolSet {
  const toolSet: ToolSet = {};
  for (const def of ALL_TOOLS) {
    const schemaObj =
      config.provider === "gemini"
        ? sanitizeSchemaForGemini(def.inputSchema)
        : def.inputSchema;
    toolSet[def.name] = tool({
      description: def.description,
      inputSchema: jsonSchema<Record<string, unknown>>(schemaObj as unknown as JSONSchema7),
      execute: async (input) => {
        if (callbacks?.onBeforeToolExecute) {
          await callbacks.onBeforeToolExecute(def.name);
        }
        const args = input && typeof input === "object" && !Array.isArray(input) ? input : {};
        try {
          const output =
            def.name === "web_search"
              ? await executeWebSearch(typeof args.query === "string" ? args.query : "", config)
              : await callTool(def.name, args, user);
          callbacks?.onToolSucceeded?.(def.name);
          return output;
        } catch (err) {
          const msg = err instanceof ToolError ? err.message : "Tool execution failed";
          throw new Error(msg);
        }
      },
    });
  }
  return toolSet;
}

export function formatStreamError(err: unknown, apiKey: string): string {
  if (err instanceof Error) {
    return sanitizeErrorText(err.message || "AI provider request failed", apiKey);
  }
  if (typeof err === "string") {
    return sanitizeErrorText(err, apiKey);
  }
  return "AI provider request failed";
}

export async function createAiChatStream(params: {
  user: McpUser;
  config: AiChatConfig;
  messages: UIMessage[];
  currentDate?: string;
  abortSignal?: AbortSignal;
  originalMessages?: UIMessage[];
  generateMessageId?: () => string;
  onStepEnd?: UIMessageStreamOptions<UIMessage>["onStepEnd"];
  onEnd?: UIMessageStreamOptions<UIMessage>["onEnd"];
  onBeforeToolExecute?: (toolName: string) => Promise<void>;
  onToolSucceeded?: (toolName: string) => void;
}) {
  const {
    user,
    config,
    messages,
    currentDate,
    abortSignal,
    originalMessages,
    generateMessageId,
    onStepEnd,
    onEnd,
    onBeforeToolExecute,
    onToolSucceeded,
  } = params;

  const [systemPrompt, modelMessages] = await Promise.all([
    buildSystemPrompt(user, currentDate),
    convertToModelMessages(messages),
  ]);

  const model = createLanguageModel(config);
  const tools = buildAiTools(user, config, { onBeforeToolExecute, onToolSucceeded });

  const result = streamText({
    model,
    instructions: systemPrompt,
    messages: modelMessages,
    tools,
    stopWhen: isStepCount(MAX_TOOL_ROUNDS),
    abortSignal,
    timeout: {
      totalMs: TOTAL_STREAM_TIMEOUT_MS,
      stepMs: REQUEST_TIMEOUT_MS,
    },
  });

  return toUIMessageStream({
    stream: result.stream,
    tools,
    originalMessages,
    generateMessageId,
    onStepEnd,
    onEnd,
    onError: (err) => formatStreamError(err, config.apiKey),
  });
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
    { ssrfSafe: Boolean(config.baseUrl) },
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
