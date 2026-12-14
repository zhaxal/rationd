import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { checkSameOriginCsrf, generateId, getAuthUser } from "@/lib/get-user";
import {
  dayBoundsInTz,
  isValidCalendarDate,
  localTimeInTz,
  zonedWallToUtc,
} from "@/lib/time";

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
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "Invalid JSON body" });
      return;
    }
    const { from, to } = body as { from?: unknown; to?: unknown };

    if (
      typeof from !== "string" ||
      typeof to !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(from) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
      !isValidCalendarDate(from) ||
      !isValidCalendarDate(to)
    ) {
      res.status(422).json({ error: "from and to must be valid YYYY-MM-DD dates" });
      return;
    }

    if (from === to) {
      res.status(400).json({ error: "Source and destination day are the same" });
      return;
    }

    const { start, end } = dayBoundsInTz(from, user.timezone);
    const source = await db
      .selectFrom("food_entry")
      .selectAll()
      .where("user_id", "=", user.id)
      .where("consumed_at", ">=", start.toISOString())
      .where("consumed_at", "<", end.toISOString())
      .execute();

    if (source.length === 0) {
      res.status(200).json({ copied: 0 });
      return;
    }

    const now = new Date().toISOString();
    await db
      .insertInto("food_entry")
      .values(
        source.map((e) => ({
          id: generateId(),
          user_id: user.id,
          name: e.name,
          calories: e.calories,
          protein: e.protein,
          carbs: e.carbs,
          fat: e.fat,
          fiber: e.fiber,
          sugar: e.sugar,
          sodium: e.sodium,
          meal_type: e.meal_type,
          product_id: e.product_id,
          quantity: e.quantity,
          quantity_unit: e.quantity_unit,
          source: "ui",
          consumed_at: zonedWallToUtc(
            to,
            localTimeInTz(e.consumed_at, user.timezone),
            user.timezone,
          ).toISOString(),
          created_at: now,
        })),
      )
      .execute();

    res.status(200).json({ copied: source.length });
    return;
  } catch (error) {
    console.error("Error in entries/copy handler:", error);
    res.status(500).json({ error: "Internal Server Error" });
    return;
  }
}
