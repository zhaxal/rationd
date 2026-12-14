import type { NextApiRequest, NextApiResponse } from "next";
import { db, likeContains } from "@/database";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";
import { ProductServiceError, serializeProduct, upsertProduct } from "@/lib/products";
import { isServingUnit, parseStrictNumber, type Basis, type ServingUnit } from "@/lib/units";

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
        const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
        let query = db
          .selectFrom("product")
          .selectAll()
          .where("user_id", "=", user.id)
          .orderBy("updated_at", "desc");

        if (q) {
          query = query.where((eb) =>
            eb.or([likeContains("name", q), likeContains("brand", q)]),
          );
        }

        const rows = await query.execute();
        res.status(200).json({ products: rows.map(serializeProduct) });
      } catch (err) {
        console.error("Error in products GET handler:", err);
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
        const basisRaw = b.basis ?? "100g";
        if (basisRaw !== "100g" && basisRaw !== "100ml") {
          res.status(422).json({ error: "basis must be 100g or 100ml" });
          return;
        }

        const calories = parseStrictNumber(b.calories);
        if (calories === null || calories < 0 || calories > 100_000) {
          res.status(422).json({ error: "calories must be a non-negative number" });
          return;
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

        let servingSize: number | null | undefined;
        if (b.servingSize !== undefined) {
          if (b.servingSize === null || b.servingSize === "") servingSize = null;
          else {
            const s = parseStrictNumber(b.servingSize);
            if (s === null || s <= 0 || s > 100_000) {
              res.status(422).json({ error: "servingSize must be > 0" });
              return;
            }
            servingSize = s;
          }
        }

        let servingUnit: ServingUnit | null | undefined;
        if (b.servingUnit !== undefined) {
          if (b.servingUnit === null || b.servingUnit === "") servingUnit = null;
          else if (!isServingUnit(b.servingUnit)) {
            res.status(422).json({ error: "Invalid servingUnit" });
            return;
          } else servingUnit = b.servingUnit;
        }

        let servingGrams: number | null | undefined;
        if (b.servingGrams !== undefined && b.servingGrams !== null && b.servingGrams !== "") {
          const sg = parseStrictNumber(b.servingGrams);
          if (sg === null || sg <= 0 || sg > 100_000) {
            res.status(422).json({ error: "servingGrams must be > 0" });
            return;
          }
          servingGrams = sg;
        }

        let brand: string | null | undefined;
        if (b.brand !== undefined) {
          if (b.brand === null) brand = null;
          else if (typeof b.brand !== "string" || b.brand.length > 200) {
            res.status(422).json({ error: "Invalid brand" });
            return;
          } else {
            brand = b.brand.trim() || null;
          }
        }
        let barcode: string | null | undefined;
        if (b.barcode !== undefined) {
          if (b.barcode === null) barcode = null;
          else if (typeof b.barcode !== "string" || b.barcode.length > 64) {
            res.status(422).json({ error: "Invalid barcode" });
            return;
          } else {
            barcode = b.barcode.trim() || null;
          }
        }

        const { product, created } = await upsertProduct(
          user.id,
          {
            name,
            brand,
            barcode,
            basis: basisRaw as Basis,
            calories,
            protein,
            carbs,
            fat,
            fiber,
            sugar,
            sodium,
            servingSize,
            servingUnit,
            servingGrams,
          },
          "manual",
        );

        res.status(created ? 201 : 200).json({ product });
        return;
      } catch (err) {
        if (err instanceof ProductServiceError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        console.error("Error in products POST handler:", err);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "POST"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
