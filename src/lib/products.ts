import type { Selectable } from "kysely";
import { db } from "@/database";
import type { Product } from "@/types/db";
import { generateId } from "./get-user";
import { normaliseServing, toBase, type Basis, type ServingUnit } from "./units";

export class ProductServiceError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface SerializedProduct {
  id: string;
  userId: string;
  name: string;
  brand: string | null;
  barcode: string | null;
  basis: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
  servingSize: number | null;
  servingUnit: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
}

export function serializeProduct(p: Selectable<Product>): SerializedProduct {
  return {
    id: p.id,
    userId: p.user_id,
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
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

export interface ProductUpsertInput {
  name: string;
  brand?: string | null;
  barcode?: string | null;
  basis: Basis;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
  servingSize?: number | null;
  servingUnit?: ServingUnit | null;
  servingGrams?: number | null;
}

export function validateServingForBasis(
  basis: Basis,
  servingSize: number | null,
  servingUnit: ServingUnit | null,
): void {
  if (servingSize != null && servingUnit != null) {
    if (toBase(1, servingUnit, basis, null) === null) {
      throw new ProductServiceError(
        `Serving unit "${servingUnit}" is incompatible with basis "${basis}"`,
        422,
      );
    }
  }
}

export async function upsertProduct(
  userId: string,
  input: ProductUpsertInput,
  source: "manual" | "mcp" | "openfoodfacts" = "manual",
): Promise<{ product: SerializedProduct; created: boolean }> {
  const cleanBrand = input.brand?.trim() || null;
  if (cleanBrand && cleanBrand.length > 200) {
    throw new ProductServiceError("brand must be 200 characters or fewer", 422);
  }
  const barcodeProvided = input.barcode !== undefined;
  const cleanBarcode = input.barcode === undefined ? undefined : input.barcode?.trim() || null;
  if (cleanBarcode && cleanBarcode.length > 64) {
    throw new ProductServiceError("barcode must be 64 characters or fewer", 422);
  }

  const serving = normaliseServing(
    {
      servingSize: input.servingSize,
      servingUnit: input.servingUnit,
      servingGrams: input.servingGrams,
    },
    input.basis,
  );
  validateServingForBasis(input.basis, serving.servingSize, serving.servingUnit);

  let existing: Selectable<Product> | undefined;
  if (cleanBarcode) {
    existing = await db
      .selectFrom("product")
      .selectAll()
      .where("user_id", "=", userId)
      .where("barcode", "=", cleanBarcode)
      .executeTakeFirst();
  } else {
    let q = db
      .selectFrom("product")
      .selectAll()
      .where("user_id", "=", userId)
      .where("name", "=", input.name);
    q = cleanBrand === null ? q.where("brand", "is", null) : q.where("brand", "=", cleanBrand);
    existing = await q.executeTakeFirst();
  }

  const now = new Date().toISOString();
  const baseValues = {
    name: input.name,
    brand: cleanBrand,
    basis: input.basis,
    calories: input.calories,
    protein: input.protein,
    carbs: input.carbs,
    fat: input.fat,
    fiber: input.fiber,
    sugar: input.sugar,
    sodium: input.sodium,
    serving_size: serving.servingSize,
    serving_unit: serving.servingUnit,
    updated_at: now,
  };

  try {
    if (existing) {
      const updated = await db
        .updateTable("product")
        .set({
          ...baseValues,
          ...(barcodeProvided ? { barcode: cleanBarcode ?? null } : {}),
        })
        .where("id", "=", existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { product: serializeProduct(updated), created: false };
    }

    const created = await db
      .insertInto("product")
      .values({
        id: generateId(),
        user_id: userId,
        ...baseValues,
        barcode: cleanBarcode ?? null,
        source,
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { product: serializeProduct(created), created: true };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || "";
    if (code.startsWith("SQLITE_CONSTRAINT")) {
      if (cleanBarcode) {
        const raced = await db
          .selectFrom("product")
          .selectAll()
          .where("user_id", "=", userId)
          .where("barcode", "=", cleanBarcode)
          .executeTakeFirst();
        if (raced) {
          const updated = await db
            .updateTable("product")
            .set({ ...baseValues, barcode: cleanBarcode })
            .where("id", "=", raced.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          return { product: serializeProduct(updated), created: false };
        }
      }
      throw new ProductServiceError("A product with that barcode already exists", 409);
    }
    throw err;
  }
}

interface OFFResponse {
  status?: number;
  product?: {
    product_name?: string;
    brands?: string;
    quantity?: string;
    serving_quantity?: number | string;
    nutriments?: Record<string, number | string | undefined>;
  };
}

const nonNegNum = (v: unknown): number => {
  const n = typeof v === "string" ? parseFloat(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

export interface OFFBarcodeResult {
  name: string;
  brand: string | null;
  barcode: string;
  basis: Basis;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
  servingSize: number | null;
  servingUnit: ServingUnit | null;
}

export async function lookupOrFetchBarcode(
  userId: string,
  code: string,
  opts?: { autoSave?: boolean },
): Promise<
  | { source: "saved"; product: SerializedProduct }
  | { source: "openfoodfacts"; product: OFFBarcodeResult; savedProduct?: SerializedProduct }
  | { source: "none"; product: null; fetchFailed?: boolean }
> {
  const saved = await db
    .selectFrom("product")
    .selectAll()
    .where("user_id", "=", userId)
    .where("barcode", "=", code)
    .executeTakeFirst();
  if (saved) return { source: "saved", product: serializeProduct(saved) };

  let data: OFFResponse;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(
      `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json` +
        "?fields=product_name,brands,quantity,serving_quantity,serving_size,nutriments",
      {
        headers: { "User-Agent": "DietTracker/1.0 (self-hosted personal app)" },
        signal: controller.signal,
      },
    );
    if (!res.ok) return { source: "none", product: null };
    data = (await res.json()) as OFFResponse;
  } catch {
    return { source: "none", product: null, fetchFailed: true };
  } finally {
    clearTimeout(timeout);
  }

  if (data.status !== 1 || !data.product) {
    return { source: "none", product: null };
  }

  const p = data.product;
  const n = p.nutriments ?? {};
  const isDrink = /\b\d+\s*(ml|l|cl)\b/i.test(p.quantity ?? "");
  const basis: Basis = isDrink ? "100ml" : "100g";
  const servingQty = nonNegNum(p.serving_quantity);

  const kcalRaw =
    n["energy-kcal_100g"] != null
      ? nonNegNum(n["energy-kcal_100g"])
      : n["energy-kj_100g"] != null
        ? nonNegNum(n["energy-kj_100g"]) / 4.184
        : 0;

  const offProduct: OFFBarcodeResult = {
    name: (p.product_name || "").trim() || `Barcode ${code}`,
    brand: (p.brands || "").split(",")[0]?.trim() || null,
    barcode: code,
    basis,
    calories: Math.round(kcalRaw),
    protein: Math.round(nonNegNum(n["proteins_100g"]) * 10) / 10,
    carbs: Math.round(nonNegNum(n["carbohydrates_100g"]) * 10) / 10,
    fat: Math.round(nonNegNum(n["fat_100g"]) * 10) / 10,
    fiber: Math.round(nonNegNum(n["fiber_100g"]) * 10) / 10,
    sugar: Math.round(nonNegNum(n["sugars_100g"]) * 10) / 10,
    sodium: Math.round(nonNegNum(n["sodium_100g"]) * 1000),
    servingSize: servingQty > 0 ? servingQty : null,
    servingUnit: servingQty > 0 ? (isDrink ? "ml" : "g") : null,
  };

  if (opts?.autoSave) {
    const hasAnyNutrition =
      n["energy-kcal_100g"] != null ||
      n["energy-kj_100g"] != null ||
      offProduct.calories > 0 ||
      offProduct.protein > 0 ||
      offProduct.carbs > 0 ||
      offProduct.fat > 0;
    if (hasAnyNutrition) {
      const { product: savedProduct } = await upsertProduct(
        userId,
        offProduct,
        "openfoodfacts",
      );
      return { source: "openfoodfacts", product: offProduct, savedProduct };
    }
  }

  return { source: "openfoodfacts", product: offProduct };
}
