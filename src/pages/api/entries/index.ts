import type { NextApiRequest, NextApiResponse } from "next";
import type { Selectable } from "kysely";
import { db } from "@/database";
import { checkSameOriginCsrf, generateId, getAuthUser } from "@/lib/get-user";
import { dayBoundsInTz, isValidCalendarDate } from "@/lib/time";
import {
  isMealType,
  isQuantityUnit,
  normaliseQuantity,
  parseStrictNumber,
  type QuantityUnit,
} from "@/lib/units";
import type { FoodEntry } from "@/types/db";

export function serializeFoodEntry(e: Selectable<FoodEntry>) {
  return {
    id: e.id,
    userId: e.user_id,
    name: e.name,
    calories: e.calories,
    protein: e.protein,
    carbs: e.carbs,
    fat: e.fat,
    fiber: e.fiber,
    sugar: e.sugar,
    sodium: e.sodium,
    mealType: e.meal_type,
    productId: e.product_id,
    quantity: e.quantity,
    quantityUnit: e.quantity_unit,
    source: e.source,
    consumedAt: e.consumed_at,
    createdAt: e.created_at,
  };
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { method } = req;
  if (!checkSameOriginCsrf(req, res)) return;
  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  switch (method) {
    case "GET": {
      try {
        const dateParam = typeof req.query.date === "string" ? req.query.date : undefined;
        let query = db
          .selectFrom("food_entry")
          .selectAll()
          .where("user_id", "=", user.id)
          .orderBy("consumed_at", "desc");

        if (dateParam) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam) || !isValidCalendarDate(dateParam)) {
            res.status(422).json({ error: "date must be a valid YYYY-MM-DD calendar date" });
            return;
          }
          const { start, end } = dayBoundsInTz(dateParam, user.timezone);
          query = query
            .where("consumed_at", ">=", start.toISOString())
            .where("consumed_at", "<", end.toISOString());
        }

        const rows = await query.execute();
        res.status(200).json({ entries: rows.map(serializeFoodEntry) });
        return;
      } catch (error) {
        console.error("Error in entries GET handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    case "POST": {
      try {
        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          res.status(400).json({ error: "Invalid JSON body" });
          return;
        }
        const b = body as Record<string, unknown>;

        const name = typeof b.name === "string" ? b.name.trim() : "";
        if (!name || name.length > 200) {
          res.status(422).json({ error: "name is required (1-200 chars)" });
          return;
        }

        const cal = parseStrictNumber(b.calories);
        if (cal === null || !Number.isInteger(cal) || cal < 0 || cal > 100_000) {
          res.status(422).json({ error: "calories must be a non-negative integer" });
          return;
        }

        if (!isMealType(b.mealType)) {
          res.status(422).json({ error: "Invalid mealType" });
          return;
        }

        const nonNeg = (v: unknown, label: string): number | null => {
          if (v === undefined || v === null || v === "") return 0;
          const n = parseStrictNumber(v);
          if (n === null || n < 0 || n > 1_000_000) {
            res.status(422).json({ error: `Invalid ${label}` });
            return null;
          }
          return n;
        };

        const protein = nonNeg(b.protein, "protein");
        if (protein === null) return;
        const carbs = nonNeg(b.carbs, "carbs");
        if (carbs === null) return;
        const fat = nonNeg(b.fat, "fat");
        if (fat === null) return;
        const fiber = nonNeg(b.fiber, "fiber");
        if (fiber === null) return;
        const sugar = nonNeg(b.sugar, "sugar");
        if (sugar === null) return;
        const sodium = nonNeg(b.sodium, "sodium");
        if (sodium === null) return;

        let productId: string | null = null;
        if (b.productId !== undefined && b.productId !== null) {
          if (typeof b.productId !== "string" || !b.productId.trim()) {
            res.status(422).json({ error: "Invalid productId" });
            return;
          }
          const owned = await db
            .selectFrom("product")
            .select("id")
            .where("id", "=", b.productId)
            .where("user_id", "=", user.id)
            .executeTakeFirst();
          if (!owned) {
            res.status(422).json({ error: "Referenced product not found" });
            return;
          }
          productId = owned.id;
        }

        let quantity: number | null | undefined;
        if (b.quantity !== undefined && b.quantity !== null) {
          const qn = parseStrictNumber(b.quantity);
          if (qn === null || qn <= 0 || qn > 100_000) {
            res.status(422).json({ error: "quantity must be > 0" });
            return;
          }
          quantity = qn;
        } else if (b.quantity === null) {
          quantity = null;
        }

        let quantityUnit: QuantityUnit | null | undefined;
        if (b.quantityUnit !== undefined && b.quantityUnit !== null) {
          if (!isQuantityUnit(b.quantityUnit)) {
            res.status(422).json({ error: "Invalid quantityUnit" });
            return;
          }
          quantityUnit = b.quantityUnit;
        } else if (b.quantityUnit === null) {
          quantityUnit = null;
        }

        let quantityGrams: number | null | undefined;
        if (b.quantityGrams !== undefined && b.quantityGrams !== null) {
          const qg = parseStrictNumber(b.quantityGrams);
          if (qg === null || qg <= 0 || qg > 100_000) {
            res.status(422).json({ error: "quantityGrams must be > 0" });
            return;
          }
          quantityGrams = qg;
        }

        let consumedAt = new Date().toISOString();
        if (b.consumedAt !== undefined) {
          if (typeof b.consumedAt !== "string" || Number.isNaN(Date.parse(b.consumedAt))) {
            res.status(422).json({ error: "Invalid consumedAt timestamp" });
            return;
          }
          consumedAt = new Date(b.consumedAt).toISOString();
        }

        const source = b.source === "mcp" ? "mcp" : "ui";
        const normQty = normaliseQuantity({ quantity, quantityUnit, quantityGrams });
        const now = new Date().toISOString();

        const created = await db
          .insertInto("food_entry")
          .values({
            id: generateId(),
            user_id: user.id,
            name,
            calories: cal,
            protein,
            carbs,
            fat,
            fiber,
            sugar,
            sodium,
            meal_type: b.mealType,
            product_id: productId,
            quantity: normQty.quantity,
            quantity_unit: normQty.quantityUnit,
            source,
            consumed_at: consumedAt,
            created_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        res.status(201).json({ entry: serializeFoodEntry(created) });
        return;
      } catch (error) {
        console.error("Error in entries POST handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "POST"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
