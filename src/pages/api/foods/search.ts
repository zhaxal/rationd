import type { NextApiRequest, NextApiResponse } from "next";
import { getAuthUser } from "@/lib/get-user";

interface OFFProduct {
  product_name?: string;
  brands?: string;
  nutriments?: Record<string, number | string | undefined>;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
  if (!q) {
    res.status(200).json({ results: [] });
    return;
  }

  const url =
    "https://world.openfoodfacts.org/cgi/search.pl?" +
    new URLSearchParams({
      search_terms: q,
      search_simple: "1",
      action: "process",
      json: "1",
      page_size: "20",
      fields: "product_name,brands,nutriments",
    }).toString();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);

  try {
    const offRes = await fetch(url, {
      headers: { "User-Agent": "DietTracker/1.0 (self-hosted personal app)" },
      signal: controller.signal,
    });

    if (!offRes.ok) {
      res.status(200).json({ results: [], unavailable: true });
      return;
    }

    const data = (await offRes.json()) as { products?: OFFProduct[] };
    const num = (v: unknown) => {
      if (v === "" || v === null || v === undefined) return NaN;
      const n = typeof v === "string" ? parseFloat(v) : (v as number);
      return Number.isFinite(n) && n >= 0 ? n : NaN;
    };
    const clamp = (n: number, max: number) => (Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0);

    const results = (data.products ?? [])
      .flatMap((p) => {
        const n = p.nutriments ?? {};
        const name = [p.product_name, p.brands ? `(${p.brands})` : ""]
          .filter(Boolean)
          .join(" ")
          .trim()
          .slice(0, 200);
        const kcalNum = num(n["energy-kcal_100g"]);
        const kjNum = num(n["energy-kj_100g"]);
        const pNum = num(n["proteins_100g"]);
        const cNum = num(n["carbohydrates_100g"]);
        const fNum = num(n["fat_100g"]);

        const kcalRaw = Number.isFinite(kcalNum)
          ? kcalNum
          : Number.isFinite(kjNum)
            ? kjNum / 4.184
            : 0;
        const hasNutrition =
          Number.isFinite(kcalNum) ||
          Number.isFinite(kjNum) ||
          (Number.isFinite(pNum) && pNum > 0) ||
          (Number.isFinite(cNum) && cNum > 0) ||
          (Number.isFinite(fNum) && fNum > 0);
        if (!name || (!hasNutrition && kcalRaw <= 0)) return [];
        return [
          {
            name,
            calories: Math.round(clamp(kcalRaw, 10_000)),
            protein: Math.round(clamp(pNum, 1000) * 10) / 10,
            carbs: Math.round(clamp(cNum, 1000) * 10) / 10,
            fat: Math.round(clamp(fNum, 1000) * 10) / 10,
            fiber: Math.round(clamp(num(n["fiber_100g"]), 1000) * 10) / 10,
            sugar: Math.round(clamp(num(n["sugars_100g"]), 1000) * 10) / 10,
            sodium: Math.round(clamp(num(n["sodium_100g"]) * 1000, 100_000)),
          },
        ];
      })
      .slice(0, 15);

    res.status(200).json({ results });
  } catch {
    res.status(200).json({ results: [], unavailable: true });
  } finally {
    clearTimeout(timeout);
  }
}
