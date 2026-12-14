import {
  isMealType,
  isQuantityUnit,
  isServingUnit,
  type MealType,
  type QuantityUnit,
  type ServingUnit,
} from "./units";

export interface FoodDraft {
  q: string;
  name: string;
  vals: {
    calories: string;
    protein: string;
    carbs: string;
    fat: string;
    fiber: string;
    sugar: string;
    sodium: string;
  };
  reference:
    | { kind: "portion" }
    | { kind: "per"; amount: number; unit: QuantityUnit }
    | { kind: "unitless" };
  amount: string;
  unit: QuantityUnit;
  multiple: string;
  serving: { size: number; unit: ServingUnit } | null;
  productId: string | null;
  origin: { label: string; detail: string } | null;
  showTrace: boolean;
  // Blank leave-blank state preserves deliberate historical-day choice
  meal: MealType | null;
}

type DraftStore = { userId: string; days: Record<string, FoodDraft> };
const KEY = "diet.food-drafts.v1";
const MAX_DAYS = 14;
// Also retain drafts for the current session when browser storage is unavailable.
let memory: DraftStore | null = null;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function parseDraft(raw: unknown): FoodDraft | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.q !== "string" || typeof raw.name !== "string") return null;
  if (!isRecord(raw.vals)) return null;
  const vals = raw.vals;
  for (const field of ["calories", "protein", "carbs", "fat", "fiber", "sugar", "sodium"] as const) {
    if (typeof vals[field] !== "string") return null;
  }

  if (!isRecord(raw.reference)) return null;
  let reference: FoodDraft["reference"];
  if (raw.reference.kind === "portion") {
    reference = { kind: "portion" };
  } else if (raw.reference.kind === "unitless") {
    reference = { kind: "unitless" };
  } else if (
    raw.reference.kind === "per" &&
    typeof raw.reference.amount === "number" &&
    Number.isFinite(raw.reference.amount) &&
    raw.reference.amount > 0 &&
    isQuantityUnit(raw.reference.unit)
  ) {
    reference = { kind: "per", amount: raw.reference.amount, unit: raw.reference.unit };
  } else {
    return null;
  }

  if (
    typeof raw.amount !== "string" ||
    !isQuantityUnit(raw.unit) ||
    typeof raw.multiple !== "string" ||
    typeof raw.showTrace !== "boolean"
  ) {
    return null;
  }

  let serving: FoodDraft["serving"] = null;
  if (raw.serving !== null && raw.serving !== undefined) {
    if (
      !isRecord(raw.serving) ||
      typeof raw.serving.size !== "number" ||
      !Number.isFinite(raw.serving.size) ||
      raw.serving.size <= 0 ||
      !isServingUnit(raw.serving.unit)
    ) {
      return null;
    }
    serving = { size: raw.serving.size, unit: raw.serving.unit };
  }

  let productId: string | null = null;
  if (raw.productId !== null && raw.productId !== undefined) {
    if (typeof raw.productId !== "string") return null;
    productId = raw.productId;
  }

  let origin: FoodDraft["origin"] = null;
  if (raw.origin !== null && raw.origin !== undefined) {
    if (
      !isRecord(raw.origin) ||
      typeof raw.origin.label !== "string" ||
      typeof raw.origin.detail !== "string"
    ) {
      return null;
    }
    origin = { label: raw.origin.label, detail: raw.origin.detail };
  }

  let meal: FoodDraft["meal"] = null;
  if (raw.meal !== null && raw.meal !== undefined) {
    if (!isMealType(raw.meal)) return null;
    meal = raw.meal;
  }

  return {
    q: raw.q,
    name: raw.name,
    vals: {
      calories: vals.calories as string,
      protein: vals.protein as string,
      carbs: vals.carbs as string,
      fat: vals.fat as string,
      fiber: vals.fiber as string,
      sugar: vals.sugar as string,
      sodium: vals.sodium as string,
    },
    reference,
    amount: raw.amount,
    unit: raw.unit,
    multiple: raw.multiple,
    serving,
    productId,
    origin,
    showTrace: raw.showTrace,
    meal,
  };
}

function readStore(): DraftStore | null {
  try {
    if (typeof localStorage === "undefined") return memory;
    const raw = localStorage.getItem(KEY);
    if (!raw) return memory;
    const obj = JSON.parse(raw) as { userId?: unknown; days?: unknown } | null;
    if (!obj || typeof obj.userId !== "string" || !obj.days || typeof obj.days !== "object") {
      return null;
    }
    const validDays: Record<string, FoodDraft> = {};
    for (const [k, v] of Object.entries(obj.days as Record<string, unknown>)) {
      const parsed = parseDraft(v);
      if (parsed) validDays[k] = parsed;
    }
    memory = { userId: obj.userId, days: validDays };
    return memory;
  } catch {
    return memory;
  }
}

export function readFoodDraft(userId: string, date: string): FoodDraft | null {
  const store = readStore();
  return store?.userId === userId ? store.days[date] ?? null : null;
}

export function writeFoodDraft(userId: string, date: string, draft: FoodDraft | null) {
  const previous = readStore();
  const days = previous?.userId === userId ? { ...previous.days } : {};
  if (draft) days[date] = draft;
  else delete days[date];
  const keys = Object.keys(days).sort();
  while (keys.length > MAX_DAYS) {
    const oldest = keys.shift();
    if (oldest) delete days[oldest];
  }
  memory = { userId, days };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(KEY, JSON.stringify(memory));
    }
  } catch {
    /* keep session draft */
  }
}

export function clearFoodDrafts() {
  memory = null;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(KEY);
    }
  } catch {
    /* unavailable storage */
  }
}

export function clearFoodDraftsUnless(userId: string) {
  const store = readStore();
  if (store && store.userId !== userId) clearFoodDrafts();
}
