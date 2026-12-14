import type { NextApiRequest, NextApiResponse } from "next";
import type { Selectable } from "kysely";
import { db } from "@/database";
import { checkSameOriginCsrf, generateId, getAuthUser } from "@/lib/get-user";
import { isMealType, parseStrictNumber, type MealType } from "@/lib/units";
import type { Favorite } from "@/types/db";

function serializeFavorite(f: Selectable<Favorite>) {
  return {
    id: f.id,
    userId: f.user_id,
    name: f.name,
    calories: f.calories,
    protein: f.protein,
    carbs: f.carbs,
    fat: f.fat,
    fiber: f.fiber,
    sugar: f.sugar,
    sodium: f.sodium,
    mealType: f.meal_type,
    createdAt: f.created_at,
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
        const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const [favorites, recentEntries] = await Promise.all([
        db
          .selectFrom("favorite")
          .selectAll()
          .where("user_id", "=", user.id)
          .orderBy("created_at", "desc")
          .execute(),
        db
          .selectFrom("food_entry")
          .selectAll()
          .where("user_id", "=", user.id)
          .where("consumed_at", ">=", since)
          .orderBy("consumed_at", "desc")
          .limit(2000)
          .execute(),
      ]);

      const pinned = new Set(favorites.map((f) => f.name.toLowerCase()));
      type Agg = {
        name: string;
        count: number;
        lastAt: string;
        byMeal: Record<string, number>;
        macros: Record<string, unknown>;
      };
      const byName = new Map<string, Agg>();

      for (const e of recentEntries) {
        const key = e.name.toLowerCase();
        if (pinned.has(key)) continue;

        const existing = byName.get(key);
        if (existing) {
          existing.count += 1;
          existing.byMeal[e.meal_type] = (existing.byMeal[e.meal_type] ?? 0) + 1;
          continue;
        }
        byName.set(key, {
          name: e.name,
          count: 1,
          lastAt: e.consumed_at,
          byMeal: { [e.meal_type]: 1 },
          macros: {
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
          },
        });
      }

      const recent = [...byName.values()]
        .sort(
          (a, b) =>
            b.count - a.count || Date.parse(b.lastAt) - Date.parse(a.lastAt),
        )
        .slice(0, 30)
        .map((a) => ({
          ...a.macros,
          name: a.name,
          count: a.count,
          lastAt: a.lastAt,
          byMeal: a.byMeal,
        }));

        res.status(200).json({
          favorites: favorites.map(serializeFavorite),
          recent,
        });
      } catch (error) {
        console.error("Error in favorites GET handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
      }
      return;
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
          res.status(422).json({ error: "name is required" });
          return;
        }
        const cal = parseStrictNumber(b.calories);
        if (cal === null || !Number.isInteger(cal) || cal < 0 || cal > 100_000) {
          res.status(422).json({ error: "calories must be a non-negative integer" });
          return;
        }
        let mealType: MealType | null = null;
        if (b.mealType !== undefined && b.mealType !== null) {
          if (!isMealType(b.mealType)) {
            res.status(422).json({ error: "Invalid mealType" });
            return;
          }
          mealType = b.mealType;
        }

        const readOpt = (v: unknown, label: string): number | null => {
          if (v === undefined || v === null || v === "") return 0;
          const n = parseStrictNumber(v);
          if (n === null || n < 0 || n > 1_000_000) {
            res.status(422).json({ error: `Invalid ${label}` });
            return null;
          }
          return n;
        };

        const protein = readOpt(b.protein, "protein");
        if (protein === null) return;
        const carbs = readOpt(b.carbs, "carbs");
        if (carbs === null) return;
        const fat = readOpt(b.fat, "fat");
        if (fat === null) return;
        const fiber = readOpt(b.fiber, "fiber");
        if (fiber === null) return;
        const sugar = readOpt(b.sugar, "sugar");
        if (sugar === null) return;
        const sodium = readOpt(b.sodium, "sodium");
        if (sodium === null) return;

        const created = await db
          .insertInto("favorite")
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
            meal_type: mealType,
            created_at: new Date().toISOString(),
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        res.status(201).json({ favorite: serializeFavorite(created) });
        return;
      } catch (error) {
        console.error("Error in favorites POST handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "POST"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
