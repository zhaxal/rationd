import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";
import { isMealType, isQuantityUnit, parseStrictNumber } from "@/lib/units";
import { serializeFoodEntry } from "./index";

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

  const id = typeof req.query.id === "string" ? req.query.id : "";
  if (!id) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  let existing;
  try {
    existing = await db
      .selectFrom("food_entry")
      .selectAll()
      .where("id", "=", id)
      .where("user_id", "=", user.id)
      .executeTakeFirst();
  } catch (error) {
    console.error("Error in entries/[id] lookup:", error);
    res.status(500).json({ error: "Internal Server Error" });
    return;
  }

  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  switch (method) {
    case "GET":
      res.status(200).json({ entry: serializeFoodEntry(existing) });
      return;

    case "PATCH": {
      try {
        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          res.status(400).json({ error: "Invalid JSON body" });
          return;
        }
        const b = body as Record<string, unknown>;
        const update: Record<string, unknown> = {};

        if (b.name !== undefined) {
          if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 200) {
            res.status(422).json({ error: "Invalid name" });
            return;
          }
          update.name = b.name.trim();
        }
        if (b.calories !== undefined) {
          const cal = parseStrictNumber(b.calories);
          if (cal === null || !Number.isInteger(cal) || cal < 0 || cal > 100_000) {
            res.status(422).json({ error: "Invalid calories" });
            return;
          }
          update.calories = cal;
        }
        for (const field of ["protein", "carbs", "fat", "fiber", "sugar", "sodium"] as const) {
          if (b[field] !== undefined) {
            const n = parseStrictNumber(b[field]);
            if (n === null || n < 0 || n > 1_000_000) {
              res.status(422).json({ error: `Invalid ${field}` });
              return;
            }
            update[field] = n;
          }
        }
        if (b.mealType !== undefined) {
          if (!isMealType(b.mealType)) {
            res.status(422).json({ error: "Invalid mealType" });
            return;
          }
          update.meal_type = b.mealType;
        }
        if (b.quantity !== undefined) {
          if (b.quantity === null) {
            update.quantity = null;
            if (b.quantityUnit === undefined) update.quantity_unit = null;
          } else {
            const qn = parseStrictNumber(b.quantity);
            if (qn === null || qn <= 0 || qn > 100_000) {
              res.status(422).json({ error: "Invalid quantity" });
              return;
            }
            update.quantity = qn;
          }
        }
        if (b.quantityUnit !== undefined) {
          if (b.quantityUnit === null) {
            update.quantity_unit = null;
          } else if (!isQuantityUnit(b.quantityUnit)) {
            res.status(422).json({ error: "Invalid quantityUnit" });
            return;
          } else {
            update.quantity_unit = b.quantityUnit;
          }
        }
        if (b.consumedAt !== undefined) {
          if (typeof b.consumedAt !== "string" || Number.isNaN(Date.parse(b.consumedAt))) {
            res.status(422).json({ error: "Invalid consumedAt" });
            return;
          }
          update.consumed_at = new Date(b.consumedAt).toISOString();
        }

        const effectiveQuantity = update.quantity !== undefined ? update.quantity : existing.quantity;
        const effectiveUnit =
          update.quantity_unit !== undefined ? update.quantity_unit : existing.quantity_unit;
        if (effectiveQuantity !== null && !effectiveUnit) {
          res.status(422).json({ error: "quantityUnit is required when quantity is set" });
          return;
        }

        if (Object.keys(update).length === 0) {
          res.status(422).json({ error: "No fields provided" });
          return;
        }

        const updated = await db
          .updateTable("food_entry")
          .set(update)
          .where("id", "=", existing.id)
          .where("user_id", "=", user.id)
          .returningAll()
          .executeTakeFirstOrThrow();

        res.status(200).json({ entry: serializeFoodEntry(updated) });
        return;
      } catch (error) {
        console.error("Error in entries PATCH handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    case "DELETE": {
      try {
        await db
          .deleteFrom("food_entry")
          .where("id", "=", existing.id)
          .where("user_id", "=", user.id)
          .execute();
        res.status(200).json({ ok: true });
      } catch (error) {
        console.error("Error in entries DELETE handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
      }
      return;
    }

    default:
      res.setHeader("Allow", ["GET", "PATCH", "DELETE"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
