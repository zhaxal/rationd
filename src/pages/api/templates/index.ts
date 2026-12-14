import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { checkSameOriginCsrf, generateId, getAuthUser } from "@/lib/get-user";
import { isMealType, isQuantityUnit, parseStrictNumber } from "@/lib/units";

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
        const rows = await db
        .selectFrom("meal_template")
        .selectAll()
        .where("user_id", "=", user.id)
        .orderBy("created_at", "desc")
        .execute();

      const templates = rows.map((t) => {
        let items: unknown = [];
        try {
          items = JSON.parse(t.items);
        } catch {
          items = [];
        }
        return {
          id: t.id,
          userId: t.user_id,
          name: t.name,
          items,
          createdAt: t.created_at,
        };
      });

        res.status(200).json({ templates });
      } catch (error) {
        console.error("Error in templates GET handler:", error);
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
          res.status(422).json({ error: "name is required (1-200 chars)" });
          return;
        }
        if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > 100) {
          res.status(422).json({ error: "items must be an array of 1 to 100 items" });
          return;
        }

        const cleanItems: Record<string, unknown>[] = [];
        const productIds: string[] = [];

        for (const raw of b.items) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            res.status(422).json({ error: "Each item must be an object" });
            return;
          }
          const it = raw as Record<string, unknown>;
          const itemName = typeof it.name === "string" ? it.name.trim() : "";
          const cal = parseStrictNumber(it.calories);
          if (!itemName || cal === null || !Number.isInteger(cal) || cal < 0 || !isMealType(it.mealType)) {
            res.status(422).json({ error: "Each item requires name, non-negative integer calories, and valid mealType" });
            return;
          }
          let productId: string | undefined;
          if (it.productId !== undefined && it.productId !== null) {
            if (typeof it.productId !== "string" || !it.productId.trim()) {
              res.status(422).json({ error: "Invalid productId in item" });
              return;
            }
            productId = it.productId.trim();
            productIds.push(productId);
          }
          let quantity: number | undefined;
          if (it.quantity !== undefined && it.quantity !== null) {
            const qn = parseStrictNumber(it.quantity);
            if (qn === null || qn <= 0) {
              res.status(422).json({ error: "Invalid quantity in item" });
              return;
            }
            quantity = qn;
          }
          let quantityUnit: string | undefined;
          if (it.quantityUnit !== undefined && it.quantityUnit !== null) {
            if (!isQuantityUnit(it.quantityUnit)) {
              res.status(422).json({ error: "Invalid quantityUnit in item" });
              return;
            }
            quantityUnit = it.quantityUnit;
          }

          const readOpt = (v: unknown, label: string): number | null => {
            if (v === undefined || v === null || v === "") return 0;
            const n = parseStrictNumber(v);
            if (n === null || n < 0 || n > 1_000_000) {
              res.status(422).json({ error: `Invalid ${label} in item` });
              return null;
            }
            return n;
          };

          if (cal > 100_000) {
            res.status(422).json({ error: "Item calories exceeds limit" });
            return;
          }
          const protein = readOpt(it.protein, "protein");
          if (protein === null) return;
          const carbs = readOpt(it.carbs, "carbs");
          if (carbs === null) return;
          const fat = readOpt(it.fat, "fat");
          if (fat === null) return;
          const fiber = readOpt(it.fiber, "fiber");
          if (fiber === null) return;
          const sugar = readOpt(it.sugar, "sugar");
          if (sugar === null) return;
          const sodium = readOpt(it.sodium, "sodium");
          if (sodium === null) return;

          cleanItems.push({
            name: itemName,
            calories: cal,
            protein,
            carbs,
            fat,
            fiber,
            sugar,
            sodium,
            mealType: it.mealType,
            ...(productId ? { productId } : {}),
            ...(quantity !== undefined ? { quantity } : {}),
            ...(quantityUnit !== undefined ? { quantityUnit } : {}),
          });
        }

        if (productIds.length > 0) {
          const uniq = [...new Set(productIds)];
          const owned = await db
            .selectFrom("product")
            .select("id")
            .where("user_id", "=", user.id)
            .where("id", "in", uniq)
            .execute();
          if (owned.length !== uniq.length) {
            res.status(422).json({ error: "Referenced product not found" });
            return;
          }
        }

        const created = await db
          .insertInto("meal_template")
          .values({
            id: generateId(),
            user_id: user.id,
            name,
            items: JSON.stringify(cleanItems),
            created_at: new Date().toISOString(),
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        res.status(201).json({
          template: {
            id: created.id,
            userId: created.user_id,
            name: created.name,
            items: cleanItems,
            createdAt: created.created_at,
          },
        });
        return;
      } catch (error) {
        console.error("Error in templates POST handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "POST"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
