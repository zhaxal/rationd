import type { NextApiRequest, NextApiResponse } from "next";
import { db, likeContains } from "@/database";
import { generateId, getUserByApiKey } from "./get-user";
import { lookupOrFetchBarcode, ProductServiceError, upsertProduct } from "./products";
import { resolvePublicOrigin } from "./openapi";
import {
  dayBoundsInTz,
  isValidCalendarDate,
  isValidTimeZone,
  localDateInTz,
  shiftCalendarDate,
  todayInTz,
  zonedWallToUtc,
} from "./time";
import {
  baseUnitFor,
  BODY_WEIGHT_DECIMALS,
  formatQuantity,
  fromKg,
  isMealType,
  isQuantityUnit,
  isServingUnit,
  isWeightUnit,
  MEALS,
  parseStrictNumber,
  QUANTITY_UNITS,
  SERVING_UNITS,
  toBase,
  toKg,
  unitLabel,
  WEIGHT_UNITS,
  type Basis,
  type MealType,
  type QuantityUnit,
  type ServingUnit,
  type WeightUnit,
} from "./units";
import {
  formatWorkoutNote,
  generateObsidianExport,
  normalizeExerciseName,
  parseMultiWorkoutMarkdown,
  parseWorkoutNote,
} from "./workout-parser";
import {
  formatSetSummary,
  getExerciseFullHistory,
  getExerciseSummariesBatch,
  getWorkoutMacroSummary,
  getWorkoutMuscleProgress,
  loadSerializedWorkout,
  loadSerializedWorkoutsBatch,
  upsertWorkoutForDay,
  WorkoutValidationError,
} from "./workout-stats";
import { WORKOUT_TEMPLATES } from "./workout-templates";

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export class ResourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourceError";
  }
}

export interface McpUser {
  id: string;
  timezone: string;
  weightUnit: string;
}

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export const MCP_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

const OFFSET_LESS_ISO = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)$/;

export function resolveConsumedAt(value: string | undefined, tz: string): Date {
  if (!value) return new Date();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    if (!isValidCalendarDate(value)) {
      throw new ToolError(`Invalid calendar date: ${value}`);
    }
    return zonedWallToUtc(value, "12:00:00.000", tz);
  }
  const wallMatch = OFFSET_LESS_ISO.exec(value.trim());
  if (wallMatch) {
    const [, datePart, rawTime] = wallMatch;
    if (!isValidCalendarDate(datePart)) {
      throw new ToolError(`Invalid calendar date: ${value}`);
    }
    const timePart =
      rawTime.length === 5
        ? `${rawTime}:00.000`
        : rawTime.length === 8
          ? `${rawTime}.000`
          : rawTime;
    const resolved = zonedWallToUtc(datePart, timePart, tz);
    if (Number.isNaN(resolved.getTime())) {
      throw new ToolError(`Invalid timestamp: ${value}`);
    }
    return resolved;
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new ToolError(`Invalid timestamp: ${value}`);
  }
  return d;
}

const nutrientProps = {
  protein: { type: "number", minimum: 0, description: "grams" },
  carbs: { type: "number", minimum: 0, description: "grams" },
  fat: { type: "number", minimum: 0, description: "grams" },
  fiber: { type: "number", minimum: 0, description: "grams" },
  sugar: { type: "number", minimum: 0, description: "grams" },
  sodium: { type: "number", minimum: 0, description: "milligrams" },
};

export const TOOLS = [
  {
    name: "lookup_barcode",
    description:
      "Look up a food product by its barcode digits (EAN/UPC). Automatically checks the user's saved product catalog first. If not found locally, it queries Open Food Facts and AUTOMATICALLY saves the discovered product into the user's permanent catalog. ALWAYS call this when a barcode is visible in a photo or provided by the user.",
    inputSchema: {
      type: "object",
      required: ["barcode"],
      properties: {
        barcode: {
          type: "string",
          description: "EAN or UPC barcode digits (6 to 14 numeric digits)",
        },
      },
    },
  },
  {
    name: "save_product",
    description:
      "Save a product's nutrition label to the user's permanent catalog, with values per 100g/100ml. ALWAYS call this when you scan or read a nutrition table or macro table from a photo or text — this saves the product permanently to the user's library so they never have to photograph it again. Re-saving the same barcode (or same name+brand) updates the existing entry instead of duplicating it. After saving, use log_meal with the returned productId and quantity eaten.",
    inputSchema: {
      type: "object",
      required: ["name", "calories"],
      properties: {
        name: { type: "string", description: "Product name, e.g. 'Greek yoghurt 2%'" },
        brand: { type: "string", description: "Brand or manufacturer, if shown" },
        barcode: { type: "string", description: "EAN/UPC digits, if visible" },
        basis: {
          type: "string",
          enum: ["100g", "100ml"],
          description: "Whether the label values are per 100g or per 100ml. Default 100g.",
        },
        calories: { type: "number", minimum: 0, description: "kcal per 100g/100ml" },
        ...nutrientProps,
        servingSize: {
          type: "number",
          exclusiveMinimum: 0,
          description: "One serving = N of servingUnit, if the label states it",
        },
        servingUnit: {
          type: "string",
          enum: [...SERVING_UNITS],
          description: "Unit of servingSize (g, oz, ml, or floz).",
        },
      },
    },
  },
  {
    name: "search_products",
    description: "Search the user's saved product catalog by name or brand. Returns matching product IDs and per-100g/100ml nutrition.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring to match against name or brand (omit to list recent)" },
      },
    },
  },
  {
    name: "delete_product",
    description: "Delete a saved product from the catalog by id.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string" } },
    },
  },
  {
    name: "log_meal",
    description:
      "Log a single food entry. Either pass productId + quantity (+ unit) to auto-scale from a saved product, OR pass name + calories (+ optional macros) directly.",
    inputSchema: {
      type: "object",
      required: ["mealType"],
      properties: {
        name: { type: "string", description: "Food name (required if productId is not given)" },
        calories: { type: "integer", minimum: 0, description: "kcal (required if productId is not given)" },
        ...nutrientProps,
        mealType: { type: "string", enum: [...MEALS] },
        productId: { type: "string", description: "ID of a saved product to scale from" },
        quantity: { type: "number", exclusiveMinimum: 0, description: "Amount eaten in `unit`" },
        unit: { type: "string", enum: [...QUANTITY_UNITS], description: "g, oz, ml, floz, or serving" },
        consumedAt: { type: "string", description: "Optional ISO timestamp or YYYY-MM-DD" },
      },
    },
  },
  {
    name: "log_meal_items",
    description:
      "Log multiple food items in one transaction (e.g. a full meal plate). Each item can reference productId + quantity + unit or provide name + calories directly.",
    inputSchema: {
      type: "object",
      required: ["mealType", "items"],
      properties: {
        mealType: { type: "string", enum: [...MEALS] },
        consumedAt: { type: "string", description: "Optional ISO timestamp or YYYY-MM-DD" },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 30,
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              calories: { type: "integer", minimum: 0 },
              ...nutrientProps,
              productId: { type: "string" },
              quantity: { type: "number", exclusiveMinimum: 0 },
              unit: { type: "string", enum: [...QUANTITY_UNITS] },
            },
          },
        },
      },
    },
  },
  {
    name: "get_summary",
    description: "Get calorie and macro totals for a day compared against daily goals.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD — defaults to today" },
      },
    },
  },
  {
    name: "list_entries",
    description: "List all food entries logged for a day with IDs and macros.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD — defaults to today" },
      },
    },
  },
  {
    name: "delete_entry",
    description: "Delete a logged food entry by id.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string" } },
    },
  },
  {
    name: "set_goals",
    description: "Update daily nutrition targets, weightUnit, timezone, or body profile fields.",
    inputSchema: {
      type: "object",
      properties: {
        dailyCalories: { type: ["integer", "null"], minimum: 0 },
        dailyProtein: { type: ["number", "null"], minimum: 0 },
        dailyCarbs: { type: ["number", "null"], minimum: 0 },
        dailyFat: { type: ["number", "null"], minimum: 0 },
        dailyFiber: { type: ["number", "null"], minimum: 0 },
        dailySugar: { type: ["number", "null"], minimum: 0 },
        dailySodium: { type: ["number", "null"], minimum: 0 },
        weightUnit: { type: "string", enum: [...WEIGHT_UNITS] },
        timezone: { type: "string" },
        sex: { type: ["string", "null"], enum: ["male", "female", null] },
        birthYear: { type: ["integer", "null"], minimum: 1900, maximum: 2100 },
        heightCm: { type: ["number", "null"], minimum: 50, maximum: 300 },
      },
    },
  },
  {
    name: "log_weight",
    description: "Log a body weight measurement.",
    inputSchema: {
      type: "object",
      required: ["weight"],
      properties: {
        weight: { type: "number", exclusiveMinimum: 0, maximum: 1000 },
        unit: { type: "string", enum: [...WEIGHT_UNITS] },
        loggedAt: { type: "string", description: "Optional ISO timestamp or YYYY-MM-DD" },
      },
    },
  },
  {
    name: "list_weight",
    description: "List body weight measurements from the last 30 days.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_favorites",
    description: "List pinned favorite foods and top 10 recent foods from the last 30 days.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "save_favorite",
    description: "Save a favorite meal/food item for quick logging.",
    inputSchema: {
      type: "object",
      required: ["name", "calories"],
      properties: {
        name: { type: "string" },
        calories: { type: "integer", minimum: 0 },
        ...nutrientProps,
        mealType: { type: "string", enum: [...MEALS] },
      },
    },
  },
  {
    name: "log_workout",
    description: "Log or update a gym workout session for a given day using Obsidian-style markdown.",
    inputSchema: {
      type: "object",
      required: ["note"],
      properties: {
        date: { type: "string", description: "YYYY-MM-DD — defaults to today" },
        title: { type: "string", description: "Optional title (or use '# Title' in note)" },
        note: {
          type: "string",
          description:
            "Obsidian markdown note: exercise name on its own line followed by '- weight x reps' set lines. Supports warmup '(warmup)', '@RPE', 'BW', '+15kg', comma shorthand, and '// comment' notes.",
        },
      },
    },
  },
  {
    name: "get_workout",
    description: "Get the workout log and exercise performance stats for a date.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD — defaults to today" },
      },
    },
  },
  {
    name: "get_exercise_history",
    description: "Get performance progression, lifetime bests (top weight, 1RM), and past sessions for a specific exercise (e.g. 'Bench Press').",
    inputSchema: {
      type: "object",
      required: ["exercise"],
      properties: {
        exercise: { type: "string", description: "Name of the exercise" },
      },
    },
  },
  {
    name: "suggest_next_workout",
    description: "Inspects previous workouts for a routine (e.g. 'Push Day') and drafts a progressive overload workout note for today.",
    inputSchema: {
      type: "object",
      properties: {
        routine: { type: "string", description: "Routine title, e.g. 'Push Day', 'Pull Day', 'Legs'. Defaults to 'Push Day'." },
      },
    },
  },
  {
    name: "import_workouts",
    description:
      "Bulk import multiple workouts from Obsidian markdown text or a structured workouts array. Call once with dryRun: true first to preview before committing.",
    inputSchema: {
      type: "object",
      properties: {
        markdown: { type: "string", description: "Multi-day Obsidian markdown string" },
        workouts: {
          type: "array",
          maxItems: 365,
          items: {
            type: "object",
            required: ["date", "note"],
            properties: {
              date: { type: "string", description: "YYYY-MM-DD" },
              title: { type: "string" },
              note: { type: "string" },
            },
          },
        },
        dryRun: { type: "boolean" },
        overwrite: {
          type: "boolean",
          description: "Whether to overwrite existing workouts on matching dates (default: false).",
        },
      },
    },
  },
  {
    name: "export_workouts",
    description: "Export all workouts in clean Obsidian markdown journal format or structured JSON.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["markdown", "json"] },
        startDate: { type: "string" },
        endDate: { type: "string" },
      },
    },
  },
  {
    name: "get_workout_summary",
    description: "Get gym performance analytics: total volume, sessions, sets, reps, and muscle group distribution.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 365 },
      },
    },
  },
  {
    name: "get_workout_progress",
    description: "Get period-over-period progressive overload by muscle region (rolling N days vs prior N days; default 7).",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 180 },
        date: { type: "string" },
      },
    },
  },
  {
    name: "draft_workout_from_previous",
    description:
      "Create a workout day for today (or a given date) prefilled with exercises from the most recent matching workout and each exercise's previous weights/reps in // comments for progressive overload.",
    inputSchema: {
      type: "object",
      required: ["routine"],
      properties: {
        routine: {
          type: "string",
          description: "Routine title or partial name to match, e.g. 'Upper Day', 'Push Day', 'Legs'.",
        },
        date: {
          type: "string",
          description: "Target date YYYY-MM-DD (defaults to today in user timezone).",
        },
        overwrite: {
          type: "boolean",
          description: "Whether to overwrite an existing workout on the target date (default: false).",
        },
      },
    },
  },
];

export const RESOURCES = [
  {
    uri: "diet://today/summary",
    name: "Today's Nutrition Summary",
    description: "Daily calorie & macro totals for today, compared against daily goals",
    mimeType: "application/json",
  },
  {
    uri: "diet://today/entries",
    name: "Today's Food Entries",
    description: "All meals and food entries logged for today in chronological order",
    mimeType: "application/json",
  },
  {
    uri: "diet://catalog/products",
    name: "Saved Product Catalog",
    description: "User's permanent library of scanned nutrition labels and barcodes",
    mimeType: "application/json",
  },
  {
    uri: "diet://user/goals",
    name: "Nutrition Goals & Profile",
    description: "Daily calorie and macro targets, weight unit, and timezone",
    mimeType: "application/json",
  },
  {
    uri: "diet://weight/recent",
    name: "Recent Weight Logs",
    description: "Recent body weight entries (last 30 days)",
    mimeType: "application/json",
  },
];

export const SERVER_INSTRUCTIONS = `rationd MCP Server — Instructions for AI Assistants:

1. AUTOMATICALLY SAVE SCANNED NUTRITION TABLES & LABELS:
- Whenever the user photos, shares, or provides a nutrition facts table or product label:
  -> ALWAYS call 'save_product' to save it to their permanent catalog first!
  -> Provide the values per 100g or 100ml basis. Include barcode, brand, and serving size whenever visible.
  -> After saving, if the user consumed a portion, call 'log_meal' with the returned 'productId' and the quantity eaten.

2. BARCODE SCANNING & LOOKUP:
- When a barcode is visible in a photo or provided as digits:
  -> Call 'lookup_barcode' immediately.
  -> If found on Open Food Facts, 'lookup_barcode' automatically saves the product into the user's catalog and returns its productId.
  -> If not found, read the nutrition table and call 'save_product' including the 'barcode' field.

3. LOGGING MEALS:
- For MULTI-ITEM MEALS, call 'log_meal_items' to log all items in ONE tool call.
- For single items, call 'log_meal'.
- Whenever possible, log using 'productId' + 'quantity' + 'unit' with 'mealType'.

4. REAL-TIME CONTEXT RESOURCES:
- diet://today/summary, diet://today/entries, diet://catalog/products, diet://user/goals, diet://weight/recent.

5. LOGGING WORKOUTS (GYM):
- Use 'draft_workout_from_previous' when the user wants to set up a workout day with their previous matching session's weights/reps in // comments for progressive overload.
- Use 'log_workout' for a single day's session.
- For bulk history, use 'import_workouts' with dryRun: true first.
- Use 'suggest_next_workout', 'get_exercise_history', 'get_workout', 'get_workout_summary', and 'get_workout_progress'.`;

const INSTRUCTIONS = SERVER_INSTRUCTIONS;

// ── Manual argument validation helpers (no Zod) ───────────────────────────

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function nonEmptyStr(v: unknown, label: string, max = 200): string {
  if (typeof v !== "string" || !v.trim()) {
    throw new ToolError(`Invalid arguments — ${label} must be a non-empty string`);
  }
  if (v.length > max) {
    throw new ToolError(`Invalid arguments — ${label} must be at most ${max} characters`);
  }
  return v.trim();
}

function optCalendarDate(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !isValidCalendarDate(v)) {
    throw new ToolError("Invalid arguments — date must be a valid YYYY-MM-DD");
  }
  return v;
}

function nonNegNum(v: unknown, label: string, max = 1_000_000): number {
  const n = parseStrictNumber(v);
  if (n === null || n < 0 || n > max) {
    throw new ToolError(`Invalid arguments — ${label} must be between 0 and ${max}`);
  }
  return n;
}

function optNonNegNum(v: unknown, label: string, fallback = 0, max = 1_000_000): number {
  if (v === undefined || v === null) return fallback;
  return nonNegNum(v, label, max);
}

function posNum(v: unknown, label: string, max = 100_000): number {
  const n = parseStrictNumber(v);
  if (n === null || n <= 0 || n > max) {
    throw new ToolError(`Invalid arguments — ${label} must be > 0 and <= ${max}`);
  }
  return n;
}

function optInt(v: unknown, label: string, min: number, max: number, fallback: number): number {
  if (v === undefined || v === null) return fallback;
  const n = parseStrictNumber(v);
  if (n === null || !Number.isInteger(n) || n < min || n > max) {
    throw new ToolError(`Invalid arguments — ${label} must be an integer between ${min} and ${max}`);
  }
  return n;
}

interface MealItemParsed {
  name?: string;
  calories?: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
  productId?: string;
  quantity?: number;
  unit?: QuantityUnit;
  grams?: number;
}

function parseMealItem(raw: Record<string, unknown>): MealItemParsed {
  const productId = typeof raw.productId === "string" && raw.productId.trim() ? raw.productId.trim() : undefined;
  const rawName = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
  if (rawName && rawName.length > 200) {
    throw new ToolError("name must be at most 200 characters");
  }
  const name = rawName;
  const caloriesRaw = raw.calories !== undefined ? Math.round(nonNegNum(raw.calories, "calories", 100_000)) : undefined;

  if (!productId && (!name || caloriesRaw === undefined)) {
    throw new ToolError("Provide either productId (+ quantity) or both name and calories");
  }

  let unit: QuantityUnit | undefined;
  const unitCandidate = raw.unit ?? raw.quantityUnit;
  if (unitCandidate !== undefined && unitCandidate !== null) {
    if (!isQuantityUnit(unitCandidate)) {
      throw new ToolError(`Invalid unit "${String(unitCandidate)}". Expected one of: ${QUANTITY_UNITS.join(", ")}`);
    }
    unit = unitCandidate;
  }

  return {
    name,
    calories: caloriesRaw,
    protein: optNonNegNum(raw.protein, "protein"),
    carbs: optNonNegNum(raw.carbs, "carbs"),
    fat: optNonNegNum(raw.fat, "fat"),
    fiber: optNonNegNum(raw.fiber, "fiber"),
    sugar: optNonNegNum(raw.sugar, "sugar"),
    sodium: optNonNegNum(raw.sodium, "sodium"),
    productId,
    quantity: raw.quantity !== undefined && raw.quantity !== null ? posNum(raw.quantity, "quantity") : undefined,
    unit,
    grams: raw.grams !== undefined && raw.grams !== null ? posNum(raw.grams, "grams") : undefined,
  };
}

async function resolveMealItemEntry(a: MealItemParsed, userId: string) {
  if (a.productId) {
    const p = await db
      .selectFrom("product")
      .selectAll()
      .where("id", "=", a.productId)
      .where("user_id", "=", userId)
      .executeTakeFirst();
    if (!p) throw new ToolError(`Product ${a.productId} not found`);

    const basis = p.basis as Basis;
    const serving =
      p.serving_size != null && p.serving_unit
        ? { size: p.serving_size, unit: p.serving_unit as ServingUnit }
        : null;

    const askedUnit: QuantityUnit =
      a.unit ??
      (a.quantity != null || a.grams != null
        ? baseUnitFor(basis)
        : serving
          ? "serving"
          : baseUnitFor(basis));
    const asked = a.quantity ?? a.grams ?? (askedUnit === "serving" ? 1 : 100);

    const base = toBase(asked, askedUnit, basis, serving);
    if (base === null) {
      throw new ToolError(
        `Cannot log ${formatQuantity(asked, askedUnit)} of "${p.name}", which is measured per ${p.basis}. ` +
          `Use ${baseUnitFor(basis)}${serving ? " or serving" : ""}.`,
      );
    }
    const f = base / 100;
    return {
      entryData: {
        name: p.brand ? `${p.name} (${p.brand})` : p.name,
        calories: Math.round(p.calories * f),
        protein: Math.round(p.protein * f * 10) / 10,
        carbs: Math.round(p.carbs * f * 10) / 10,
        fat: Math.round(p.fat * f * 10) / 10,
        fiber: Math.round(p.fiber * f * 10) / 10,
        sugar: Math.round(p.sugar * f * 10) / 10,
        sodium: Math.round(p.sodium * f),
        product_id: p.id,
        quantity: asked,
        quantity_unit: askedUnit,
      },
      provenance:
        ` — ${formatQuantity(asked, askedUnit)}` +
        (askedUnit === "serving" ? ` (${base}${baseUnitFor(basis)})` : "") +
        " of saved product",
    };
  }

  const manualQty = a.quantity ?? a.grams;
  return {
    entryData: {
      name: a.name!,
      calories: Math.round(a.calories!),
      protein: a.protein,
      carbs: a.carbs,
      fat: a.fat,
      fiber: a.fiber,
      sugar: a.sugar,
      sodium: a.sodium,
      product_id: null,
      quantity: manualQty ?? null,
      quantity_unit: manualQty != null ? (a.unit ?? "g") : null,
    },
    provenance: "",
  };
}

// ── Resources ─────────────────────────────────────────────────────────────

const r1 = (n: number) => Math.round(n * 10) / 10;

export async function readResource(
  uri: string,
  user: McpUser,
): Promise<{ uri: string; mimeType: string; text: string }> {
  const userId = user.id;
  const tz = user.timezone;
  const displayUnit: WeightUnit = isWeightUnit(user.weightUnit) ? user.weightUnit : "kg";

  const dateMatch = /^diet:\/\/date\/(\d{4}-\d{2}-\d{2})\/summary$/.exec(uri);
  if (dateMatch) {
    const targetDate = dateMatch[1];
    if (!isValidCalendarDate(targetDate)) {
      throw new ResourceError(`Invalid date in resource URI: ${targetDate}`);
    }
    const { start, end } = dayBoundsInTz(targetDate, tz);
    const [entries, goals] = await Promise.all([
      db
        .selectFrom("food_entry")
        .selectAll()
        .where("user_id", "=", userId)
        .where("consumed_at", ">=", start.toISOString())
        .where("consumed_at", "<", end.toISOString())
        .execute(),
      db
        .selectFrom("user")
        .select([
          "daily_calories",
          "daily_protein",
          "daily_carbs",
          "daily_fat",
          "daily_fiber",
          "daily_sugar",
          "daily_sodium",
        ])
        .where("id", "=", userId)
        .executeTakeFirst(),
    ]);

    const totals = entries.reduce(
      (acc, e) => ({
        calories: acc.calories + e.calories,
        protein: r1(acc.protein + e.protein),
        carbs: r1(acc.carbs + e.carbs),
        fat: r1(acc.fat + e.fat),
        fiber: r1(acc.fiber + e.fiber),
        sugar: r1(acc.sugar + e.sugar),
        sodium: Math.round(acc.sodium + e.sodium),
        count: acc.count + 1,
      }),
      { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0, sugar: 0, sodium: 0, count: 0 },
    );

    const rem = (goal: number | null | undefined, cur: number, round = r1) =>
      goal != null ? round(goal - cur) : null;

    const hasAnyGoal =
      goals &&
      (goals.daily_calories != null ||
        goals.daily_protein != null ||
        goals.daily_carbs != null ||
        goals.daily_fat != null ||
        goals.daily_fiber != null ||
        goals.daily_sugar != null ||
        goals.daily_sodium != null);

    return {
      uri,
      mimeType: "application/json",
      text: JSON.stringify(
        {
          date: targetDate,
          timezone: tz,
          totals,
          goals: {
            calories: goals?.daily_calories ?? null,
            protein: goals?.daily_protein ?? null,
            carbs: goals?.daily_carbs ?? null,
            fat: goals?.daily_fat ?? null,
            fiber: goals?.daily_fiber ?? null,
            sugar: goals?.daily_sugar ?? null,
            sodium: goals?.daily_sodium ?? null,
          },
          remaining: hasAnyGoal
            ? {
                calories: rem(goals?.daily_calories, totals.calories, Math.round),
                protein: rem(goals?.daily_protein, totals.protein),
                carbs: rem(goals?.daily_carbs, totals.carbs),
                fat: rem(goals?.daily_fat, totals.fat),
                fiber: rem(goals?.daily_fiber, totals.fiber),
                sugar: rem(goals?.daily_sugar, totals.sugar),
                sodium: rem(goals?.daily_sodium, totals.sodium, Math.round),
              }
            : null,
        },
        null,
        2,
      ),
    };
  }

  switch (uri) {
    case "diet://today/summary": {
      const today = todayInTz(tz);
      const { start, end } = dayBoundsInTz(today, tz);
      const [entries, goals] = await Promise.all([
        db
          .selectFrom("food_entry")
          .selectAll()
          .where("user_id", "=", userId)
          .where("consumed_at", ">=", start.toISOString())
          .where("consumed_at", "<", end.toISOString())
          .execute(),
        db
          .selectFrom("user")
          .select([
            "daily_calories",
            "daily_protein",
            "daily_carbs",
            "daily_fat",
            "daily_fiber",
            "daily_sugar",
            "daily_sodium",
          ])
          .where("id", "=", userId)
          .executeTakeFirst(),
      ]);

      const totals = entries.reduce(
        (acc, e) => ({
          calories: acc.calories + e.calories,
          protein: r1(acc.protein + e.protein),
          carbs: r1(acc.carbs + e.carbs),
          fat: r1(acc.fat + e.fat),
          fiber: r1(acc.fiber + e.fiber),
          sugar: r1(acc.sugar + e.sugar),
          sodium: Math.round(acc.sodium + e.sodium),
          count: acc.count + 1,
        }),
        { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0, sugar: 0, sodium: 0, count: 0 },
      );

      const rem = (goal: number | null | undefined, cur: number, round = r1) =>
        goal != null ? round(goal - cur) : null;

      const hasAnyGoal =
        goals &&
        (goals.daily_calories != null ||
          goals.daily_protein != null ||
          goals.daily_carbs != null ||
          goals.daily_fat != null ||
          goals.daily_fiber != null ||
          goals.daily_sugar != null ||
          goals.daily_sodium != null);

      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(
          {
            date: today,
            timezone: tz,
            totals,
            goals: {
              calories: goals?.daily_calories ?? null,
              protein: goals?.daily_protein ?? null,
              carbs: goals?.daily_carbs ?? null,
              fat: goals?.daily_fat ?? null,
              fiber: goals?.daily_fiber ?? null,
              sugar: goals?.daily_sugar ?? null,
              sodium: goals?.daily_sodium ?? null,
            },
            remaining: hasAnyGoal
              ? {
                  calories: rem(goals?.daily_calories, totals.calories, Math.round),
                  protein: rem(goals?.daily_protein, totals.protein),
                  carbs: rem(goals?.daily_carbs, totals.carbs),
                  fat: rem(goals?.daily_fat, totals.fat),
                  fiber: rem(goals?.daily_fiber, totals.fiber),
                  sugar: rem(goals?.daily_sugar, totals.sugar),
                  sodium: rem(goals?.daily_sodium, totals.sodium, Math.round),
                }
              : null,
          },
          null,
          2,
        ),
      };
    }

    case "diet://today/entries": {
      const today = todayInTz(tz);
      const { start, end } = dayBoundsInTz(today, tz);
      const entries = await db
        .selectFrom("food_entry")
        .selectAll()
        .where("user_id", "=", userId)
        .where("consumed_at", ">=", start.toISOString())
        .where("consumed_at", "<", end.toISOString())
        .orderBy("consumed_at", "asc")
        .execute();

      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(
          {
            date: today,
            count: entries.length,
            entries: entries.map((e) => ({
              id: e.id,
              name: e.name,
              mealType: e.meal_type,
              calories: e.calories,
              protein: e.protein,
              carbs: e.carbs,
              fat: e.fat,
              fiber: e.fiber,
              sugar: e.sugar,
              sodium: e.sodium,
              quantity: e.quantity,
              quantityUnit: e.quantity_unit,
              productId: e.product_id,
              source: e.source,
              consumedAt: e.consumed_at,
            })),
          },
          null,
          2,
        ),
      };
    }

    case "diet://catalog/products": {
      const [products, countRow] = await Promise.all([
        db
          .selectFrom("product")
          .selectAll()
          .where("user_id", "=", userId)
          .orderBy("updated_at", "desc")
          .limit(100)
          .execute(),
        db
          .selectFrom("product")
          .select(db.fn.countAll<number>().as("total"))
          .where("user_id", "=", userId)
          .executeTakeFirst(),
      ]);
      const total = Number(countRow?.total ?? 0);

      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(
          {
            total,
            truncated: total > products.length,
            products: products.map((p) => ({
              id: p.id,
              name: p.name,
              brand: p.brand,
              barcode: p.barcode,
              basis: p.basis,
              calories: p.calories,
              protein: p.protein,
              carbs: p.carbs,
              fat: p.fat,
              fiber: p.fiber,
              sugar: p.sugar,
              sodium: p.sodium,
              servingSize: p.serving_size,
              servingUnit: p.serving_unit,
              source: p.source,
            })),
          },
          null,
          2,
        ),
      };
    }

    case "diet://user/goals": {
      const goals = await db
        .selectFrom("user")
        .select([
          "daily_calories as dailyCalories",
          "daily_protein as dailyProtein",
          "daily_carbs as dailyCarbs",
          "daily_fat as dailyFat",
          "daily_fiber as dailyFiber",
          "daily_sugar as dailySugar",
          "daily_sodium as dailySodium",
          "weight_unit as weightUnit",
          "timezone",
          "sex",
          "birth_year as birthYear",
          "height_cm as heightCm",
        ])
        .where("id", "=", userId)
        .executeTakeFirst();

      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(goals ?? {}, null, 2),
      };
    }

    case "diet://weight/recent": {
      const today = todayInTz(tz);
      const fromDay = shiftCalendarDate(today, -29);
      const { start } = dayBoundsInTz(fromDay, tz);
      const { end } = dayBoundsInTz(today, tz);

      const logs = await db
        .selectFrom("weight_log")
        .selectAll()
        .where("user_id", "=", userId)
        .where("logged_at", ">=", start.toISOString())
        .where("logged_at", "<", end.toISOString())
        .orderBy("logged_at", "desc")
        .limit(100)
        .execute();

      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(
          {
            unit: displayUnit,
            count: logs.length,
            logs: logs.map((l) => ({
              id: l.id,
              date: localDateInTz(l.logged_at, tz),
              weight: fromKg(l.weight, displayUnit, BODY_WEIGHT_DECIMALS),
              weightKg: l.weight,
              enteredUnit: l.unit,
              loggedAt: l.logged_at,
            })),
          },
          null,
          2,
        ),
      };
    }

    default:
      throw new ResourceError(`Unknown resource URI: ${uri}`);
  }
}

// ── Tool Execution ────────────────────────────────────────────────────────

export async function callTool(
  name: string,
  rawArgs: Record<string, unknown>,
  user: McpUser,
): Promise<string> {
  const userId = user.id;
  const tz = user.timezone;
  const userUnit: WeightUnit = isWeightUnit(user.weightUnit) ? user.weightUnit : "kg";

  switch (name) {
    case "lookup_barcode": {
      const code = nonEmptyStr(rawArgs.barcode, "barcode", 64);
      if (!/^\d{6,14}$/.test(code)) {
        throw new ToolError(`Invalid barcode format: "${code}". Expected 6 to 14 numeric digits.`);
      }

      const result = await lookupOrFetchBarcode(userId, code, { autoSave: true });
      if (result.source === "saved") {
        const existing = result.product;
        return (
          `Found saved product in catalog:\n` +
          `• Name: ${existing.name}${existing.brand ? ` (${existing.brand})` : ""}\n` +
          `• Barcode: ${existing.barcode}\n` +
          `• Basis: per ${existing.basis}\n` +
          `• Calories: ${existing.calories} kcal\n` +
          `• Macros: P ${existing.protein}g · C ${existing.carbs}g · F ${existing.fat}g (Fiber: ${existing.fiber}g, Sugar: ${existing.sugar}g, Sodium: ${existing.sodium}mg)\n` +
          `${existing.servingSize ? `• Serving size: ${existing.servingSize}${unitLabel(existing.servingUnit as ServingUnit)}\n` : ""}` +
          `• productId: ${existing.id}\n` +
          `Already in catalog! You can log it immediately with log_meal { productId: "${existing.id}", quantity, unit, mealType }.`
        );
      }

      if (result.source === "none") {
        if (result.fetchFailed) {
          return (
            `Barcode lookup for ${code} timed out or could not reach Open Food Facts. ` +
            `Please provide or read the nutrition label and call 'save_product' to save it manually.`
          );
        }
        return `Barcode ${code} not found in catalog or Open Food Facts. Please ask the user for a photo of the nutrition label, read the values, and call 'save_product' to save it.`;
      }

      if (result.savedProduct) {
        const saved = result.savedProduct;
        return (
          `Found on Open Food Facts and AUTOMATICALLY SAVED to your product catalog!\n` +
          `• Name: ${saved.name}${saved.brand ? ` (${saved.brand})` : ""}\n` +
          `• Barcode: ${saved.barcode}\n` +
          `• Basis: per ${saved.basis}\n` +
          `• Calories: ${saved.calories} kcal\n` +
          `• Macros: P ${saved.protein}g · C ${saved.carbs}g · F ${saved.fat}g (Fiber: ${saved.fiber}g, Sugar: ${saved.sugar}g, Sodium: ${saved.sodium}mg)\n` +
          `${saved.servingSize ? `• Serving size: ${saved.servingSize}${unitLabel(saved.servingUnit as ServingUnit)}\n` : ""}` +
          `• productId: ${saved.id}\n` +
          `Saved permanently. You can log it immediately with log_meal { productId: "${saved.id}", quantity, unit, mealType }.`
        );
      }

      return (
        `Found "${result.product.name}" on Open Food Facts, but nutrition values were empty so it was not auto-saved. ` +
        `Please read the nutrition label and call 'save_product' with the exact numbers.`
      );
    }

    case "save_product": {
      const pName = nonEmptyStr(rawArgs.name, "name", 200);
      const basisRaw = rawArgs.basis ?? "100g";
      if (basisRaw !== "100g" && basisRaw !== "100ml") {
        throw new ToolError("Invalid basis — expected '100g' or '100ml'");
      }
      let servingUnit: ServingUnit | null | undefined;
      if (rawArgs.servingUnit !== undefined && rawArgs.servingUnit !== null) {
        if (!isServingUnit(rawArgs.servingUnit)) {
          throw new ToolError(`Invalid servingUnit "${String(rawArgs.servingUnit)}"`);
        }
        servingUnit = rawArgs.servingUnit;
      } else if (rawArgs.servingUnit === null) {
        servingUnit = null;
      }

      try {
        const { product: p, created } = await upsertProduct(
          userId,
          {
            name: pName,
            brand: rawArgs.brand === null ? null : str(rawArgs.brand),
            barcode: rawArgs.barcode === null ? null : str(rawArgs.barcode),
            basis: basisRaw,
            calories: nonNegNum(rawArgs.calories, "calories", 100_000),
            protein: optNonNegNum(rawArgs.protein, "protein"),
            carbs: optNonNegNum(rawArgs.carbs, "carbs"),
            fat: optNonNegNum(rawArgs.fat, "fat"),
            fiber: optNonNegNum(rawArgs.fiber, "fiber"),
            sugar: optNonNegNum(rawArgs.sugar, "sugar"),
            sodium: optNonNegNum(rawArgs.sodium, "sodium"),
            servingSize:
              rawArgs.servingSize !== undefined && rawArgs.servingSize !== null
                ? posNum(rawArgs.servingSize, "servingSize")
                : rawArgs.servingSize === null
                  ? null
                  : undefined,
            servingUnit,
            servingGrams:
              rawArgs.servingGrams !== undefined && rawArgs.servingGrams !== null
                ? posNum(rawArgs.servingGrams, "servingGrams")
                : rawArgs.servingGrams === null
                  ? null
                  : undefined,
          },
          "mcp",
        );

        return (
          `${created ? "Saved" : "Updated"} product "${p.name}"${p.brand ? ` (${p.brand})` : ""} — ` +
          `per ${p.basis}: ${p.calories} kcal · P ${p.protein}g · C ${p.carbs}g · F ${p.fat}g` +
          `${p.servingSize ? ` · serving ${p.servingSize}${unitLabel(p.servingUnit as ServingUnit)}` : ""}\n` +
          `productId: ${p.id} — log it with log_meal { productId, quantity, unit, mealType }.`
        );
      } catch (err) {
        if (err instanceof ProductServiceError) throw new ToolError(err.message);
        throw err;
      }
    }

    case "search_products": {
      const query = str(rawArgs.query)?.trim();
      let q = db
        .selectFrom("product")
        .selectAll()
        .where("user_id", "=", userId)
        .orderBy("updated_at", "desc")
        .limit(51);

      if (query) {
        q = q.where((eb) =>
          eb.or([likeContains("name", query), likeContains("brand", query)]),
        );
      }

      const rows = await q.execute();
      const truncated = rows.length > 50;
      const products = truncated ? rows.slice(0, 50) : rows;
      if (products.length === 0) {
        return query
          ? `No saved products match "${query}". Ask for a photo of the label, then call save_product.`
          : "No products saved yet. Photograph a nutrition label and call save_product.";
      }
      const list = products
        .map(
          (p) =>
            `[${p.id}] ${p.name}${p.brand ? ` — ${p.brand}` : ""} · per ${p.basis}: ` +
            `${p.calories} kcal, P${p.protein} C${p.carbs} F${p.fat}` +
            `${p.serving_size ? ` · serving ${p.serving_size}${unitLabel(p.serving_unit as ServingUnit)}` : ""}`,
        )
        .join("\n");
      return truncated
        ? `${list}\n\n(Showing first 50 matches — pass a more specific query to narrow down.)`
        : list;
    }

    case "delete_product": {
      const id = nonEmptyStr(rawArgs.id, "id");
      const p = await db
        .selectFrom("product")
        .select(["id", "name"])
        .where("id", "=", id)
        .where("user_id", "=", userId)
        .executeTakeFirst();
      if (!p) throw new ToolError(`Product ${id} not found`);
      await db.transaction().execute(async (trx) => {
        await trx
          .updateTable("food_entry")
          .set({ product_id: null })
          .where("user_id", "=", userId)
          .where("product_id", "=", p.id)
          .execute();
        await trx
          .deleteFrom("product")
          .where("id", "=", p.id)
          .where("user_id", "=", userId)
          .execute();
      });
      return `Deleted product "${p.name}"`;
    }

    case "log_meal": {
      if (!isMealType(rawArgs.mealType)) {
        throw new ToolError(`Invalid mealType. Expected one of: ${MEALS.join(", ")}`);
      }
      const mealType = rawArgs.mealType as MealType;
      const item = parseMealItem(rawArgs);
      const consumedAt = resolveConsumedAt(str(rawArgs.consumedAt) ?? str(rawArgs.date), tz);
      const { entryData, provenance } = await resolveMealItemEntry(item, userId);
      const now = new Date().toISOString();

      const entry = await db
        .insertInto("food_entry")
        .values({
          id: generateId(),
          user_id: userId,
          ...entryData,
          source: "mcp",
          meal_type: mealType,
          consumed_at: consumedAt.toISOString(),
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      return (
        `Logged "${entry.name}"${provenance} — ${entry.calories} kcal` +
        ` · P ${entry.protein}g · C ${entry.carbs}g · F ${entry.fat}g` +
        ` (${entry.meal_type} on ${localDateInTz(entry.consumed_at, tz)}, id: ${entry.id})`
      );
    }

    case "log_meal_items": {
      if (!isMealType(rawArgs.mealType)) {
        throw new ToolError(`Invalid mealType. Expected one of: ${MEALS.join(", ")}`);
      }
      const mealType = rawArgs.mealType as MealType;
      if (!Array.isArray(rawArgs.items) || rawArgs.items.length === 0 || rawArgs.items.length > 30) {
        throw new ToolError("items must be an array of 1 to 30 objects");
      }
      const parsedItems = rawArgs.items.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new ToolError("Each item must be an object");
        }
        return parseMealItem(item as Record<string, unknown>);
      });

      const consumedAt = resolveConsumedAt(str(rawArgs.consumedAt) ?? str(rawArgs.date), tz);
      const resolved = await Promise.all(parsedItems.map((it) => resolveMealItemEntry(it, userId)));
      const now = new Date().toISOString();

      const createdEntries = await db.transaction().execute(async (trx) => {
        const out = [];
        for (const { entryData } of resolved) {
          const row = await trx
            .insertInto("food_entry")
            .values({
              id: generateId(),
              user_id: userId,
              ...entryData,
              source: "mcp",
              meal_type: mealType,
              consumed_at: consumedAt.toISOString(),
              created_at: now,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          out.push(row);
        }
        return out;
      });

      const totals = createdEntries.reduce(
        (acc, e) => ({
          calories: acc.calories + e.calories,
          protein: Math.round((acc.protein + e.protein) * 10) / 10,
          carbs: Math.round((acc.carbs + e.carbs) * 10) / 10,
          fat: Math.round((acc.fat + e.fat) * 10) / 10,
        }),
        { calories: 0, protein: 0, carbs: 0, fat: 0 },
      );

      const itemsSummary = createdEntries
        .map(
          (e, idx) =>
            `  • "${e.name}"${resolved[idx].provenance}: ${e.calories} kcal · P ${e.protein}g · C ${e.carbs}g · F ${e.fat}g (id: ${e.id})`,
        )
        .join("\n");

      return (
        `Logged ${createdEntries.length} items to ${mealType} on ${localDateInTz(consumedAt, tz)}:\n` +
        itemsSummary +
        `\nMeal total: ${totals.calories} kcal · P ${totals.protein}g · C ${totals.carbs}g · F ${totals.fat}g`
      );
    }

    case "get_summary": {
      const date = optCalendarDate(rawArgs.date) ?? todayInTz(tz);
      const { start, end } = dayBoundsInTz(date, tz);
      const [entries, goals] = await Promise.all([
        db
          .selectFrom("food_entry")
          .selectAll()
          .where("user_id", "=", userId)
          .where("consumed_at", ">=", start.toISOString())
          .where("consumed_at", "<", end.toISOString())
          .execute(),
        db
          .selectFrom("user")
          .select([
            "daily_calories",
            "daily_protein",
            "daily_carbs",
            "daily_fat",
            "daily_fiber",
            "daily_sugar",
            "daily_sodium",
          ])
          .where("id", "=", userId)
          .executeTakeFirst(),
      ]);

      const t = entries.reduce(
        (acc, e) => ({
          calories: acc.calories + e.calories,
          protein: acc.protein + e.protein,
          carbs: acc.carbs + e.carbs,
          fat: acc.fat + e.fat,
          fiber: acc.fiber + e.fiber,
          sugar: acc.sugar + e.sugar,
          sodium: acc.sodium + e.sodium,
          count: acc.count + 1,
        }),
        { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0, sugar: 0, sodium: 0, count: 0 },
      );

      const r = (n: number) => Math.round(n * 10) / 10;
      const line = (label: string, val: number, goal: number | null, unit: string) => {
        if (goal == null) return ` ${label}: ${r(val)}${unit}`;
        if (goal <= 0) return ` ${label}: ${r(val)}${unit} / ${goal}${unit}`;
        return ` ${label}: ${r(val)}${unit} / ${goal}${unit} (${Math.round((val / goal) * 100)}%)`;
      };

      return (
        `Summary for ${date} (${t.count} entr${t.count === 1 ? "y" : "ies"})\n` +
        line("Calories", t.calories, goals?.daily_calories ?? null, " kcal") + "\n" +
        line("Protein", t.protein, goals?.daily_protein ?? null, "g") + "\n" +
        line("Carbs", t.carbs, goals?.daily_carbs ?? null, "g") + "\n" +
        line("Fat", t.fat, goals?.daily_fat ?? null, "g") + "\n" +
        line("Fiber", t.fiber, goals?.daily_fiber ?? null, "g") + "\n" +
        line("Sugar", t.sugar, goals?.daily_sugar ?? null, "g") + "\n" +
        line("Sodium", t.sodium, goals?.daily_sodium ?? null, "mg")
      );
    }

    case "list_entries": {
      const date = optCalendarDate(rawArgs.date) ?? todayInTz(tz);
      const { start, end } = dayBoundsInTz(date, tz);
      const entries = await db
        .selectFrom("food_entry")
        .selectAll()
        .where("user_id", "=", userId)
        .where("consumed_at", ">=", start.toISOString())
        .where("consumed_at", "<", end.toISOString())
        .orderBy("consumed_at", "asc")
        .execute();

      if (entries.length === 0) return `No entries logged for ${date}.`;
      return entries
        .map((e) => {
          const portion =
            e.quantity != null && e.quantity_unit
              ? ` (${formatQuantity(e.quantity, e.quantity_unit as QuantityUnit)})`
              : "";
          return `[${e.id}] (${e.meal_type}) ${e.name}${portion} — ${e.calories} kcal · P ${e.protein}g · C ${e.carbs}g · F ${e.fat}g`;
        })
        .join("\n");
    }

    case "delete_entry": {
      const id = nonEmptyStr(rawArgs.id, "id");
      const entry = await db
        .selectFrom("food_entry")
        .select(["id", "name"])
        .where("id", "=", id)
        .where("user_id", "=", userId)
        .executeTakeFirst();
      if (!entry) throw new ToolError(`Entry ${id} not found`);
      await db.deleteFrom("food_entry").where("id", "=", entry.id).where("user_id", "=", userId).execute();
      return `Deleted "${entry.name}"`;
    }

    case "set_goals": {
      const update: Record<string, unknown> = {};
      const mapNum = (apiKey: string, dbKey: string, intOnly = false) => {
        if (rawArgs[apiKey] === undefined) return;
        if (rawArgs[apiKey] === null) {
          update[dbKey] = null;
          return;
        }
        const n = nonNegNum(rawArgs[apiKey], apiKey, intOnly ? 100_000 : 1_000_000);
        update[dbKey] = intOnly ? Math.round(n) : n;
      };

      mapNum("dailyCalories", "daily_calories", true);
      mapNum("dailyProtein", "daily_protein");
      mapNum("dailyCarbs", "daily_carbs");
      mapNum("dailyFat", "daily_fat");
      mapNum("dailyFiber", "daily_fiber");
      mapNum("dailySugar", "daily_sugar");
      mapNum("dailySodium", "daily_sodium");

      if (rawArgs.weightUnit !== undefined) {
        if (!isWeightUnit(rawArgs.weightUnit)) throw new ToolError("Invalid weightUnit");
        update.weight_unit = rawArgs.weightUnit;
      }
      if (rawArgs.timezone !== undefined) {
        const tzVal = nonEmptyStr(rawArgs.timezone, "timezone", 100);
        if (!isValidTimeZone(tzVal)) throw new ToolError(`Invalid timezone: ${tzVal}`);
        update.timezone = tzVal;
      }
      if (rawArgs.sex !== undefined) {
        if (rawArgs.sex !== null && rawArgs.sex !== "male" && rawArgs.sex !== "female") {
          throw new ToolError("Invalid sex");
        }
        update.sex = rawArgs.sex;
      }
      if (rawArgs.birthYear !== undefined) {
        update.birth_year =
          rawArgs.birthYear === null ? null : optInt(rawArgs.birthYear, "birthYear", 1900, 2100, 1990);
      }
      if (rawArgs.heightCm !== undefined) {
        if (rawArgs.heightCm === null) update.height_cm = null;
        else {
          const h = parseStrictNumber(rawArgs.heightCm);
          if (h === null || h < 50 || h > 300) throw new ToolError("heightCm must be 50..300");
          update.height_cm = h;
        }
      }

      if (Object.keys(update).length === 0) throw new ToolError("No goal fields provided");
      update.updatedAt = new Date().toISOString();
      await db.updateTable("user").set(update).where("id", "=", userId).execute();
      return `Goals updated — ${Object.entries(update)
        .filter(([k]) => k !== "updatedAt")
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ")}`;
    }

    case "log_weight": {
      const weight = posNum(rawArgs.weight, "weight", 1000);
      let entered: WeightUnit = userUnit;
      if (rawArgs.unit !== undefined && rawArgs.unit !== null) {
        if (!isWeightUnit(rawArgs.unit)) throw new ToolError("Invalid unit");
        entered = rawArgs.unit;
      }
      const loggedAt = resolveConsumedAt(str(rawArgs.loggedAt), tz);
      const now = new Date().toISOString();

      const log = await db
        .insertInto("weight_log")
        .values({
          id: generateId(),
          user_id: userId,
          weight: toKg(weight, entered),
          unit: entered,
          logged_at: loggedAt.toISOString(),
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      return (
        `Logged ${weight} ${entered} on ${localDateInTz(log.logged_at, tz)} (id: ${log.id})` +
        (entered === userUnit
          ? ""
          : ` — shown as ${fromKg(log.weight, userUnit, BODY_WEIGHT_DECIMALS)} ${userUnit} in the app`)
      );
    }

    case "list_weight": {
      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const logs = await db
        .selectFrom("weight_log")
        .selectAll()
        .where("user_id", "=", userId)
        .where("logged_at", ">=", since)
        .orderBy("logged_at", "asc")
        .limit(200)
        .execute();

      if (logs.length === 0) return "No weight logs in the last 30 days.";
      return logs
        .map(
          (l) =>
            `[${l.id}] ${localDateInTz(l.logged_at, tz)}: ${fromKg(l.weight, userUnit, BODY_WEIGHT_DECIMALS)} ${userUnit}`,
        )
        .join("\n");
    }

    case "list_favorites": {
      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const [favorites, entries] = await Promise.all([
        db
          .selectFrom("favorite")
          .selectAll()
          .where("user_id", "=", userId)
          .orderBy("created_at", "desc")
          .execute(),
        db
          .selectFrom("food_entry")
          .selectAll()
          .where("user_id", "=", userId)
          .where("consumed_at", ">=", since)
          .orderBy("consumed_at", "desc")
          .limit(2000)
          .execute(),
      ]);

      const pinnedNames = new Set(favorites.map((f) => f.name.trim().toLowerCase()));
      const seen = new Map<string, { e: (typeof entries)[number]; count: number }>();
      for (const e of entries) {
        const key = e.name.trim().toLowerCase();
        if (pinnedNames.has(key)) continue;
        const hit = seen.get(key);
        if (hit) hit.count += 1;
        else seen.set(key, { e, count: 1 });
      }
      const recentUniq = [...seen.values()]
        .sort(
          (a, b) =>
            b.count - a.count ||
            new Date(b.e.consumed_at).getTime() - new Date(a.e.consumed_at).getTime(),
        )
        .slice(0, 10);

      const favLines = favorites.map(
        (f) =>
          `★ [fav:${f.id}] ${f.name}: ${f.calories} kcal (P:${f.protein} C:${f.carbs} F:${f.fat})${f.meal_type ? ` — ${f.meal_type}` : ""}`,
      );
      const recentLines = recentUniq.map(({ e, count }) => {
        const portion =
          e.quantity != null && e.quantity_unit
            ? ` [${formatQuantity(e.quantity, e.quantity_unit as QuantityUnit)}]`
            : "";
        return `  ${e.name}${portion}: ${e.calories} kcal (P:${e.protein} C:${e.carbs} F:${e.fat}) — ${e.meal_type} (${count}×)`;
      });
      return (
        (favLines.length ? "Favorites:\n" + favLines.join("\n") + "\n\n" : "") +
        (recentLines.length ? "Recent:\n" + recentLines.join("\n") : "No recent foods.")
      );
    }

    case "save_favorite": {
      const fName = nonEmptyStr(rawArgs.name, "name", 200);
      const calories = Math.round(nonNegNum(rawArgs.calories, "calories", 100_000));
      let mealType: MealType | null = null;
      if (rawArgs.mealType !== undefined && rawArgs.mealType !== null) {
        if (!isMealType(rawArgs.mealType)) throw new ToolError("Invalid mealType");
        mealType = rawArgs.mealType;
      }

      const fav = await db
        .insertInto("favorite")
        .values({
          id: generateId(),
          user_id: userId,
          name: fName,
          calories,
          protein: optNonNegNum(rawArgs.protein, "protein"),
          carbs: optNonNegNum(rawArgs.carbs, "carbs"),
          fat: optNonNegNum(rawArgs.fat, "fat"),
          fiber: optNonNegNum(rawArgs.fiber, "fiber"),
          sugar: optNonNegNum(rawArgs.sugar, "sugar"),
          sodium: optNonNegNum(rawArgs.sodium, "sodium"),
          meal_type: mealType,
          created_at: new Date().toISOString(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      return `Saved "${fav.name}" as a favorite (id: ${fav.id})`;
    }

    case "log_workout": {
      const dateParam = optCalendarDate(rawArgs.date);
      const title = str(rawArgs.title)?.slice(0, 200);
      const note = nonEmptyStr(rawArgs.note, "note", 50_000);
      const targetDateStr = dateParam ?? todayInTz(tz);

      let saved: Awaited<ReturnType<typeof upsertWorkoutForDay>>["workout"];
      let parsedWorkout: Awaited<ReturnType<typeof upsertWorkoutForDay>>["parsed"];
      try {
        ({ workout: saved, parsed: parsedWorkout } = await db.transaction().execute((trx) =>
          upsertWorkoutForDay(trx, userId, {
            date: targetDateStr,
            title,
            rawNote: note,
            source: "mcp",
            timezone: tz,
            defaultUnit: userUnit,
          }),
        ));
      } catch (err) {
        if (err instanceof WorkoutValidationError) throw new ToolError(err.message);
        throw err;
      }

      const lines: string[] = [
        `Logged workout "${saved?.title ?? title ?? "Workout"}" for ${targetDateStr}:`,
      ];
      for (const ex of parsedWorkout.exercises) {
        const workingSets = ex.sets.filter((s) => !s.isWarmup);
        const candidates = workingSets.length > 0 ? workingSets : ex.sets;
        const topSet = [...candidates].sort(
          (a, b) => toKg(b.weight, b.unit) - toKg(a.weight, a.unit) || b.reps - a.reps,
        )[0];
        lines.push(
          `• ${ex.name}: ${ex.sets.length} set${ex.sets.length === 1 ? "" : "s"}${
            topSet ? ` (top: ${formatSetSummary(topSet, topSet.unit, { weightIsKg: false })})` : ""
          }`,
        );
      }
      return lines.join("\n");
    }

    case "get_workout": {
      const targetDateStr = optCalendarDate(rawArgs.date) ?? todayInTz(tz);
      const { start, end } = dayBoundsInTz(targetDateStr, tz);

      const row = await db
        .selectFrom("workout")
        .select(["id", "date"])
        .where("user_id", "=", userId)
        .where("date", ">=", start.toISOString())
        .where("date", "<", end.toISOString())
        .orderBy("created_at", "desc")
        .executeTakeFirst();

      if (!row) return `No workout logged for ${targetDateStr}.`;
      const workout = await loadSerializedWorkout(db, row.id);
      if (!workout) return `No workout logged for ${targetDateStr}.`;

      const lines: string[] = [`# ${workout.title} (${targetDateStr})`, "", workout.rawNote];

      if (workout.exercises.length > 0) {
        const summaries = await getExerciseSummariesBatch(
          userId,
          workout.exercises.map((we) => we.exercise),
          new Date(workout.date),
          userUnit,
          tz,
        );
        const statLines: string[] = [];
        for (const we of workout.exercises) {
          const summary = summaries[we.exerciseId];
          if (summary?.lastPerformance) {
            statLines.push(
              `• ${we.exercise.name} — previous: ${summary.lastPerformance}${summary.lastDate ? ` (${summary.lastDate})` : ""}`,
            );
          }
        }
        if (statLines.length > 0) {
          lines.push("", "Performance vs. previous session:", ...statLines);
        }
      }

      return lines.join("\n");
    }

    case "get_exercise_history": {
      const rawName = nonEmptyStr(rawArgs.exercise, "exercise", 200);
      const norm = normalizeExerciseName(rawName);

      const ex = await db
        .selectFrom("exercise")
        .selectAll()
        .where("user_id", "=", userId)
        .where("normalized", "=", norm)
        .executeTakeFirst();

      if (!ex) return `Exercise "${rawName}" not found in your workout history.`;

      const history = await getExerciseFullHistory(userId, ex.id, userUnit, tz);
      if (!history || history.sessions.length === 0) {
        return `No sessions logged yet for "${ex.name}".`;
      }

      const lines: string[] = [
        `# History: ${ex.name}`,
        `• Lifetime Best Weight: ${history.lifetime.bestWeight} ${userUnit}`,
        `• Lifetime Best 1RM: ${history.lifetime.best1RM} ${userUnit}`,
        `• Total Sessions: ${history.lifetime.totalSessions}`,
        "",
        "Recent Sessions:",
      ];

      for (const s of [...history.sessions].reverse().slice(0, 5)) {
        const setStrings = s.sets.map((set) =>
          formatSetSummary(set, userUnit, { weightIsKg: false, includeTags: true }),
        );
        lines.push(`• ${s.date} (${s.workoutTitle}): ${setStrings.join(", ")}`);
      }
      return lines.join("\n");
    }

    case "suggest_next_workout": {
      const routine = (str(rawArgs.routine) ?? "Push Day").trim().slice(0, 200) || "Push Day";

      const candidateRows = await db
        .selectFrom("workout")
        .select("id")
        .where("user_id", "=", userId)
        .where(likeContains("title", routine))
        .orderBy("date", "desc")
        .limit(10)
        .execute();

      const candidates = await loadSerializedWorkoutsBatch(
        db,
        candidateRows.map((r) => r.id),
      );
      const prev =
        candidates.find((w) => w.exercises.some((ex) => ex.sets.length > 0)) ?? null;

      if (!prev) {
        const needle = routine.toLowerCase();
        const template = WORKOUT_TEMPLATES.find(
          (t) =>
            t.name.toLowerCase().includes(needle) ||
            needle.includes(t.name.toLowerCase()) ||
            t.id === needle,
        );
        if (template) return template.rawNote(userUnit);
        return `No previous workout matching "${routine}" was found. Try specifying one of your logged routine names or one of: ${WORKOUT_TEMPLATES.map((t) => t.name).join(", ")}.`;
      }

      const weightStep = userUnit === "lb" ? 5 : 2.5;
      const suggestedExercises = prev.exercises.map((we) => ({
        name: we.exercise.name,
        sets: we.sets.map((s) => {
          const w = fromKg(s.weight, userUnit);
          if (s.isWarmup) {
            return { weight: w, unit: userUnit, reps: s.reps, isWarmup: true, isBodyweight: s.isBodyweight };
          }
          if (s.isBodyweight && w === 0) {
            return { weight: 0, unit: userUnit, reps: s.reps + 1, isWarmup: false, isBodyweight: true };
          }
          const nextReps = s.reps >= 10 ? 8 : s.reps + 1;
          const nextWeight = s.reps >= 10 ? Math.round((w + weightStep) * 10) / 10 : w;
          return { weight: nextWeight, unit: userUnit, reps: nextReps, isWarmup: false, isBodyweight: s.isBodyweight };
        }),
      }));

      return formatWorkoutNote({ title: prev.title, exercises: suggestedExercises });
    }

    case "draft_workout_from_previous": {
      const routine = nonEmptyStr(rawArgs.routine, "routine", 200);
      const targetDate = optCalendarDate(rawArgs.date) ?? todayInTz(tz);
      const overwrite = rawArgs.overwrite === true;
      const targetBounds = dayBoundsInTz(targetDate, tz);

      const candidateRows = await db
        .selectFrom("workout")
        .select("id")
        .where("user_id", "=", userId)
        .where(likeContains("title", routine))
        .where("date", "<", targetBounds.start.toISOString())
        .orderBy("date", "desc")
        .limit(10)
        .execute();

      const candidates = await loadSerializedWorkoutsBatch(
        db,
        candidateRows.map((r) => r.id),
      );
      const prev =
        candidates.find((w) => w.exercises.some((ex) => ex.sets.length > 0)) ?? null;
      if (!prev) {
        const recentRows = await db
          .selectFrom("workout")
          .select(["title", "date"])
          .where("user_id", "=", userId)
          .orderBy("date", "desc")
          .limit(5)
          .execute();
        const recentList = recentRows
          .map((r) => `${r.title} (${localDateInTz(r.date, tz)})`)
          .join(", ");
        return recentList
          ? `No previous workout matching "${routine}" was found. Recent workouts: ${recentList}.`
          : `No previous workout matching "${routine}" was found in your workout history.`;
      }

      const prevDate = localDateInTz(prev.date, tz);
      const noteLines: string[] = [`# ${prev.title}`, ""];
      for (const we of prev.exercises) {
        noteLines.push(we.exercise.name);
        if (we.sets.length > 0) {
          const prevSets = we.sets
            .map((s) => formatSetSummary(s, userUnit, { weightIsKg: true, includeTags: true }))
            .join(", ");
          noteLines.push(`// prev (${prevDate}): ${prevSets}`);
        }
        noteLines.push("");
      }
      const rawNote = noteLines.join("\n").trimEnd();

      let result: Awaited<ReturnType<typeof upsertWorkoutForDay>>;
      try {
        result = await db.transaction().execute((trx) =>
          upsertWorkoutForDay(trx, userId, {
            date: targetDate,
            title: prev.title,
            rawNote,
            source: "mcp",
            timezone: tz,
            defaultUnit: userUnit,
            overwrite,
          }),
        );
      } catch (err) {
        if (err instanceof WorkoutValidationError) throw new ToolError(err.message);
        throw err;
      }

      if (result.status === "skipped") {
        return `A workout already exists for ${targetDate}. Pass overwrite: true if you want to replace it.\n\nDrafted note:\n${rawNote}`;
      }

      return `Drafted "${prev.title}" for ${targetDate} with previous weights from ${prevDate} in comments:\n\n${rawNote}`;
    }

    case "import_workouts": {
      const markdown = str(rawArgs.markdown);
      const dryRun = Boolean(rawArgs.dryRun);
      const overwrite = rawArgs.overwrite === true;

      let itemsToImport: Array<{ date: string; title: string; rawNote: string }> = [];

      if (markdown) {
        if (markdown.length > 500_000) throw new ToolError("Markdown exceeds 500,000 characters");
        itemsToImport = parseMultiWorkoutMarkdown(markdown, userUnit, todayInTz(tz)).map((p) => ({
          date: p.date,
          title: p.title,
          rawNote: p.rawNote,
        }));
      } else if (Array.isArray(rawArgs.workouts)) {
        if (rawArgs.workouts.length > 365) throw new ToolError("Cannot import more than 365 workouts in a single call.");
        itemsToImport = rawArgs.workouts.map((w) => {
          const obj = (w || {}) as Record<string, unknown>;
          const d = optCalendarDate(obj.date);
          if (!d) throw new ToolError("Each workout must have a valid YYYY-MM-DD date");
          return {
            date: d,
            title: str(obj.title)?.slice(0, 200) || "Workout",
            rawNote: nonEmptyStr(obj.note, "note", 50_000),
          };
        });
      } else {
        throw new ToolError("Must provide either markdown or workouts array");
      }

      if (itemsToImport.length === 0) return "No valid workouts found in input.";
      if (itemsToImport.length > 365) throw new ToolError("Cannot import more than 365 workouts in a single call.");
      for (const item of itemsToImport) {
        if (item.rawNote.length > 50_000) {
          throw new ToolError(`Workout note for ${item.date} exceeds 50,000 characters`);
        }
      }

      if (dryRun) {
        const previews = itemsToImport.map((item) => {
          const parsedNote = parseWorkoutNote(item.rawNote, userUnit);
          const resolvedTitle =
            parsedNote.title && parsedNote.title !== "Workout" ? parsedNote.title : item.title;
          return `• ${item.date} (${resolvedTitle}): ${parsedNote.exercises.length} exercises, ${parsedNote.exercises.reduce((acc, e) => acc + e.sets.length, 0)} sets`;
        });
        return `[DRY RUN PREVIEW] Found ${itemsToImport.length} workouts:\n${previews.join("\n")}\n\nCall import_workouts with dryRun: false to commit.`;
      }

      let results: { createdCount: number; updatedCount: number };
      try {
        results = await db.transaction().execute(async (trx) => {
          let createdCount = 0;
          let updatedCount = 0;
          for (const item of itemsToImport) {
            const res = await upsertWorkoutForDay(trx, userId, {
              date: item.date,
              title: item.title,
              rawNote: item.rawNote,
              source: "mcp",
              timezone: tz,
              defaultUnit: userUnit,
              overwrite,
            });
            if (res.status === "created") createdCount++;
            else if (res.status === "updated") updatedCount++;
          }
          return { createdCount, updatedCount };
        });
      } catch (err) {
        if (err instanceof WorkoutValidationError) throw new ToolError(err.message);
        throw err;
      }

      return `Successfully imported ${results.createdCount + results.updatedCount} workouts (${results.createdCount} new, ${results.updatedCount} updated).`;
    }

    case "export_workouts": {
      const format = rawArgs.format === "json" ? "json" : "markdown";
      const startDate = optCalendarDate(rawArgs.startDate);
      const endDate = optCalendarDate(rawArgs.endDate);
      if (startDate && endDate && startDate > endDate) {
        throw new ToolError("startDate must not be after endDate");
      }

      let q = db
        .selectFrom("workout")
        .select("id")
        .where("user_id", "=", userId)
        .orderBy("date", "desc")
        .limit(500);
      if (startDate) q = q.where("date", ">=", dayBoundsInTz(startDate, tz).start.toISOString());
      if (endDate) q = q.where("date", "<", dayBoundsInTz(endDate, tz).end.toISOString());

      const rows = await q.execute();
      if (rows.length === 0) return "No workouts found to export.";

      const workouts = await loadSerializedWorkoutsBatch(
        db,
        rows.map((r) => r.id),
      );

      if (format === "markdown") {
        return generateObsidianExport(
          workouts.map((w) => ({
            date: localDateInTz(w.date, tz),
            title: w.title,
            rawNote: w.rawNote,
          })),
        );
      }

      return JSON.stringify(
        workouts.map((w) => ({
          date: localDateInTz(w.date, tz),
          title: w.title,
          rawNote: w.rawNote,
          notes: w.notes,
          exercises: w.exercises.map((we) => ({
            name: we.exercise.name,
            muscleGroup: we.exercise.muscleGroup,
            notes: we.notes,
            sets: we.sets.map((s) => ({
              setNumber: s.setNumber,
              weight: fromKg(s.weight, userUnit),
              weightKg: s.weight,
              unit: userUnit,
              reps: s.reps,
              isWarmup: s.isWarmup,
              isBodyweight: s.isBodyweight,
              rpe: s.rpe,
              notes: s.notes,
            })),
          })),
        })),
        null,
        2,
      );
    }

    case "get_workout_summary": {
      const days = optInt(rawArgs.days, "days", 1, 365, 30);
      const summary = await getWorkoutMacroSummary(userId, days, userUnit, tz);

      const lines: string[] = [
        `# Workout Analytics (Past ${days} Days)`,
        `• Total Sessions: ${summary.totalWorkouts}`,
        `• Total Tonnage Lifted: ${summary.totalVolume.toLocaleString()} ${userUnit}`,
        `• Total Sets Logged: ${summary.totalSets} (avg ${summary.totalWorkouts > 0 ? Math.round(summary.totalSets / summary.totalWorkouts) : 0} sets/session)`,
        `• Total Reps: ${summary.totalReps.toLocaleString()}`,
        "",
        "Muscle Group Distribution:",
      ];

      for (const [group, info] of Object.entries(summary.muscleGroups)) {
        lines.push(`• ${group}: ${info.sets} sets (${info.percentage}%)`);
      }

      if (summary.recentWorkouts.length > 0) {
        lines.push("", "Recent Sessions:");
        for (const rw of summary.recentWorkouts.slice(0, 5)) {
          lines.push(
            `• ${rw.date} · ${rw.title}: ${rw.exercisesCount} exercises, ${rw.setsCount} sets, ${rw.volume.toLocaleString()} ${userUnit}`,
          );
        }
      }

      return lines.join("\n");
    }

    case "get_workout_progress": {
      const days = optInt(rawArgs.days, "days", 1, 180, 7);
      const dateParam = optCalendarDate(rawArgs.date);
      const progress = await getWorkoutMuscleProgress(userId, userUnit, tz, dateParam, days);

      const fmtPct = (v: number | null, status: string) => {
        if (v === null) return status === "baseline" ? "NEW" : "—";
        const sign = v > 0 ? "+" : "";
        return `${sign}${v}%`;
      };

      const lines: string[] = [
        `# Muscle Progress (${days}d vs prior ${days}d: ${progress.window.currentFrom}..${progress.window.currentTo} vs ${progress.window.previousFrom}..${progress.window.previousTo})`,
      ];

      if (!progress.hasAnyData) {
        lines.push(`No workouts logged in the last ${days * 2} days.`);
        return lines.join("\n");
      }

      const st = progress.totals.strength;
      lines.push(
        `Strength overview: ${st.up} up · ${st.flat} flat · ${st.down} down · ${st.baseline} new · ${st.idle} idle`,
        "",
        "By Muscle Region:",
      );

      for (const r of progress.regions) {
        if (r.currentSets === 0 && r.previousSets === 0) continue;
        lines.push(
          `• ${r.label}: strength ${fmtPct(r.strengthDeltaPct, r.strengthStatus)}, volume ${fmtPct(r.volumeDeltaPct, r.volumeStatus)} (${r.currentSets} sets vs ${r.previousSets} prev)`,
        );
        for (const ex of r.exercises) {
          const cur = ex.currentTopSet ?? "—";
          const prev = ex.previousTopSet ?? "—";
          lines.push(`  - ${ex.name}: ${fmtPct(ex.strengthDeltaPct, ex.strengthStatus)} strength (${cur} vs ${prev})`);
        }
      }

      return lines.join("\n");
    }

    default:
      throw new ToolError(`Unknown tool: ${name}`);
  }
}

// ── Pages Router HTTP Handler ─────────────────────────────────────────────

function applyCors(res: NextApiResponse) {
  for (const [k, v] of Object.entries(MCP_CORS)) {
    res.setHeader(k, v);
  }
}

function sendRpcError(res: NextApiResponse, id: unknown, code: number, message: string, status = 200) {
  applyCors(res);
  res.status(status).json({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
}

function serverIcons(req: NextApiRequest) {
  const origin = resolvePublicOrigin(req);
  return [
    { src: `${origin}/icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
    { src: `${origin}/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] },
    { src: `${origin}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
  ];
}

export async function handleMcpRequest(req: NextApiRequest, res: NextApiResponse) {
  applyCors(res);

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  if (req.method === "GET") {
    res.status(200).json({
      name: "rationd",
      version: "1.0.0",
      protocol: `MCP ${SUPPORTED_PROTOCOL_VERSIONS[0]}`,
      description: "rationd MCP Server for AI assistants (Claude, Cursor, Windsurf, ChatGPT, etc.)",
    });
    return;
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", ["GET", "POST", "OPTIONS"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  const rawBody = req.body;
  if (
    !rawBody ||
    typeof rawBody !== "object" ||
    Array.isArray(rawBody) ||
    rawBody.jsonrpc !== "2.0" ||
    typeof rawBody.method !== "string" ||
    !rawBody.method
  ) {
    sendRpcError(res, null, -32600, "Invalid Request");
    return;
  }

  const rpcMethod = rawBody.method as string;
  const id = (rawBody as { id?: unknown }).id;
  const rawParams = (rawBody as { params?: unknown }).params;
  const params =
    rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : undefined;

  if (rpcMethod.startsWith("notifications/")) {
    res.status(204).end();
    return;
  }

  if (rpcMethod === "ping") {
    res.status(200).json({ jsonrpc: "2.0", id: id ?? null, result: {} });
    return;
  }

  if (rpcMethod === "initialize") {
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
    const negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : SUPPORTED_PROTOCOL_VERSIONS[0];
    res.status(200).json({
      jsonrpc: "2.0",
      id: id ?? null,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: {}, resources: {} },
        serverInfo: {
          name: "rationd",
          version: "1.0.0",
          icons: serverIcons(req),
        },
        instructions: INSTRUCTIONS,
      },
    });
    return;
  }

  if (rpcMethod === "tools/list") {
    res.status(200).json({ jsonrpc: "2.0", id: id ?? null, result: { tools: TOOLS } });
    return;
  }

  if (rpcMethod === "resources/list") {
    res.status(200).json({ jsonrpc: "2.0", id: id ?? null, result: { resources: RESOURCES } });
    return;
  }

  if (rpcMethod === "tools/call" || rpcMethod === "resources/read") {
    const { user, rateLimited, retryAfterSec } = await getUserByApiKey(req);
    if (rateLimited) {
      res.setHeader("Retry-After", String(retryAfterSec));
      sendRpcError(res, id, -32001, "Too many failed attempts — try again later", 429);
      return;
    }

    if (!user) {
      sendRpcError(
        res,
        id,
        -32001,
        "Unauthorized — use the connector URL from your dashboard (it includes your key)",
      );
      return;
    }

    const mcpUser: McpUser = {
      id: user.id,
      timezone: user.timezone,
      weightUnit: user.weight_unit,
    };

    if (rpcMethod === "resources/read") {
      const uri = typeof params?.uri === "string" ? params.uri : "";
      if (!uri) {
        sendRpcError(res, id, -32602, "Missing uri parameter for resources/read");
        return;
      }
      try {
        const content = await readResource(uri, mcpUser);
        res.status(200).json({
          jsonrpc: "2.0",
          id: id ?? null,
          result: { contents: [content] },
        });
      } catch (e) {
        if (e instanceof ResourceError) {
          sendRpcError(res, id, -32002, e.message);
          return;
        }
        console.error("MCP resources/read error:", e);
        sendRpcError(res, id, -32002, "Resource read failed");
      }
      return;
    }

    const toolName = typeof params?.name === "string" ? params.name : "";
    if (!toolName) {
      sendRpcError(res, id, -32602, "Missing tool name for tools/call");
      return;
    }
    const rawArgs =
      params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    try {
      const text = await callTool(toolName, rawArgs, mcpUser);
      res.status(200).json({
        jsonrpc: "2.0",
        id: id ?? null,
        result: { content: [{ type: "text", text }] },
      });
    } catch (e) {
      const safeMessage = e instanceof ToolError ? e.message : "Tool execution failed";
      if (!(e instanceof ToolError)) {
        console.error(`MCP tools/call (${toolName}) error:`, e);
      }
      res.status(200).json({
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          content: [{ type: "text", text: safeMessage }],
          isError: true,
        },
      });
    }
    return;
  }

  sendRpcError(res, id, -32601, `Method not found: ${rpcMethod}`);
}
