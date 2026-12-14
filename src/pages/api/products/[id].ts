import type { NextApiRequest, NextApiResponse } from "next";
import { db, isUniqueConstraintError } from "@/database";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";
import {
  ProductServiceError,
  serializeProduct,
  validateServingForBasis,
} from "@/lib/products";
import {
  isServingUnit,
  normaliseServing,
  parseStrictNumber,
  type Basis,
  type ServingUnit,
} from "@/lib/units";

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
  let existing;
  try {
    existing = id
      ? await db
          .selectFrom("product")
          .selectAll()
          .where("id", "=", id)
          .where("user_id", "=", user.id)
          .executeTakeFirst()
      : undefined;
  } catch (err) {
    console.error("Error in products/[id] lookup:", err);
    res.status(500).json({ error: "Internal Server Error" });
    return;
  }

  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  switch (method) {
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
        if (b.brand !== undefined) {
          if (b.brand === null) {
            update.brand = null;
          } else {
            const trimmed = String(b.brand).trim();
            if (trimmed.length > 200) {
              res.status(422).json({ error: "brand must be 200 characters or fewer" });
              return;
            }
            update.brand = trimmed || null;
          }
        }
        if (b.barcode !== undefined) {
          if (b.barcode === null) {
            update.barcode = null;
          } else {
            const trimmed = String(b.barcode).trim();
            if (trimmed.length > 64) {
              res.status(422).json({ error: "barcode must be 64 characters or fewer" });
              return;
            }
            update.barcode = trimmed || null;
          }
        }
        if (b.basis !== undefined) {
          if (b.basis !== "100g" && b.basis !== "100ml") {
            res.status(422).json({ error: "Invalid basis" });
            return;
          }
          update.basis = b.basis;
        }

        for (const f of ["calories", "protein", "carbs", "fat", "fiber", "sugar", "sodium"] as const) {
          if (b[f] !== undefined) {
            const n = parseStrictNumber(b[f]);
            if (n === null || n < 0 || n > 1_000_000) {
              res.status(422).json({ error: `Invalid ${f}` });
              return;
            }
            update[f] = n;
          }
        }

        const effectiveBasis = (update.basis ?? existing.basis) as Basis;
        const servingTouches =
          b.servingSize !== undefined || b.servingUnit !== undefined || b.servingGrams !== undefined;

        if (servingTouches) {
          let sSize: number | null | undefined;
          if (b.servingSize !== undefined) {
            if (b.servingSize === null || b.servingSize === "") sSize = null;
            else {
              const s = parseStrictNumber(b.servingSize);
              if (s === null || s <= 0) {
                res.status(422).json({ error: "Invalid servingSize" });
                return;
              }
              sSize = s;
            }
          } else {
            sSize = existing.serving_size;
          }

          let sUnit: ServingUnit | null | undefined;
          if (b.servingUnit !== undefined) {
            if (b.servingUnit === null || b.servingUnit === "") sUnit = null;
            else if (!isServingUnit(b.servingUnit)) {
              res.status(422).json({ error: "Invalid servingUnit" });
              return;
            } else sUnit = b.servingUnit;
          } else {
            sUnit = existing.serving_unit as ServingUnit | null;
          }

          let sGrams: number | null | undefined;
          if (b.servingGrams !== undefined && b.servingGrams !== null) {
            const sg = parseStrictNumber(b.servingGrams);
            if (sg === null || sg <= 0) {
              res.status(422).json({ error: "Invalid servingGrams" });
              return;
            }
            sGrams = sg;
          }

          const norm = normaliseServing(
            { servingSize: sSize, servingUnit: sUnit, servingGrams: sGrams },
            effectiveBasis,
          );
          validateServingForBasis(effectiveBasis, norm.servingSize, norm.servingUnit);
          update.serving_size = norm.servingSize;
          update.serving_unit = norm.servingUnit;
        } else if (update.basis !== undefined) {
          validateServingForBasis(
            effectiveBasis,
            existing.serving_size,
            existing.serving_unit as ServingUnit | null,
          );
        }

        if (Object.keys(update).length === 0) {
          res.status(422).json({ error: "No fields provided" });
          return;
        }

        update.updated_at = new Date().toISOString();
        const updated = await db
          .updateTable("product")
          .set(update)
          .where("id", "=", existing.id)
          .where("user_id", "=", user.id)
          .returningAll()
          .executeTakeFirstOrThrow();

        res.status(200).json({ product: serializeProduct(updated) });
        return;
      } catch (err: unknown) {
        if (err instanceof ProductServiceError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        if (isUniqueConstraintError(err)) {
          res.status(409).json({ error: "A product with that barcode already exists" });
          return;
        }
        console.error("Error in products PATCH handler:", err);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    case "DELETE": {
      try {
        await db.transaction().execute(async (trx) => {
          await trx
            .updateTable("food_entry")
            .set({ product_id: null })
            .where("user_id", "=", user.id)
            .where("product_id", "=", existing.id)
            .execute();
          await trx
            .deleteFrom("product")
            .where("id", "=", existing.id)
            .where("user_id", "=", user.id)
            .execute();
        });
        res.status(200).json({ ok: true });
      } catch (err) {
        console.error("Error in products DELETE handler:", err);
        res.status(500).json({ error: "Internal Server Error" });
      }
      return;
    }

    default:
      res.setHeader("Allow", ["PATCH", "DELETE"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
