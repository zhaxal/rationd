import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { checkSameOriginCsrf, generateId, getAuthUser } from "@/lib/get-user";
import { isValidCalendarDate, zonedWallToUtc } from "@/lib/time";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  if (!checkSameOriginCsrf(req, res)) return;
  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const id = typeof req.query.id === "string" ? req.query.id : "";
  const tpl = id
    ? await db
        .selectFrom("meal_template")
        .selectAll()
        .where("id", "=", id)
        .where("user_id", "=", user.id)
        .executeTakeFirst()
    : undefined;

  if (!tpl) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    res.status(400).json({ error: "Invalid JSON body" });
    return;
  }
  const date = (body as { date?: unknown }).date;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !isValidCalendarDate(date)) {
    res.status(422).json({ error: "date must be a valid YYYY-MM-DD calendar date" });
    return;
  }

  let items: Array<Record<string, unknown>> = [];
  try {
    const parsed = JSON.parse(tpl.items);
    if (Array.isArray(parsed)) items = parsed;
  } catch {
    res.status(422).json({ error: "Template items could not be parsed" });
    return;
  }

  if (items.length === 0) {
    res.status(200).json({ added: 0 });
    return;
  }

  const consumedAt = zonedWallToUtc(date, "12:00:00.000", user.timezone).toISOString();
  const now = new Date().toISOString();

    await db
      .insertInto("food_entry")
      .values(
        items.map((it) => ({
          id: generateId(),
          user_id: user.id,
          name: String(it.name || ""),
          calories: Math.round(Number(it.calories) || 0),
          protein: Number(it.protein) || 0,
          carbs: Number(it.carbs) || 0,
          fat: Number(it.fat) || 0,
          fiber: Number(it.fiber) || 0,
          sugar: Number(it.sugar) || 0,
          sodium: Number(it.sodium) || 0,
          meal_type: String(it.mealType || "snack"),
          product_id: typeof it.productId === "string" ? it.productId : null,
          quantity: typeof it.quantity === "number" ? it.quantity : null,
          quantity_unit: typeof it.quantityUnit === "string" ? it.quantityUnit : null,
          source: "ui",
          consumed_at: consumedAt,
          created_at: now,
        })),
      )
      .execute();

    res.status(200).json({ added: items.length });
  } catch (error) {
    console.error("Error in templates/[id]/apply handler:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
