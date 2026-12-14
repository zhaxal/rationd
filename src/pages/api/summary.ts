import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { getAuthUser } from "@/lib/get-user";
import { dayBoundsInTz, isValidCalendarDate, todayInTz } from "@/lib/time";
import { MEALS } from "@/lib/units";

interface Totals {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  sodium: number;
  count: number;
}

const emptyTotals = (): Totals => ({
  calories: 0,
  protein: 0,
  carbs: 0,
  fat: 0,
  fiber: 0,
  sugar: 0,
  sodium: 0,
  count: 0,
});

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

  const date = typeof req.query.date === "string" ? req.query.date : todayInTz(user.timezone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isValidCalendarDate(date)) {
    res.status(422).json({ error: "date must be a valid YYYY-MM-DD calendar date" });
    return;
  }

  try {
    const { start, end } = dayBoundsInTz(date, user.timezone);
  const entries = await db
    .selectFrom("food_entry")
    .selectAll()
    .where("user_id", "=", user.id)
    .where("consumed_at", ">=", start.toISOString())
    .where("consumed_at", "<", end.toISOString())
    .execute();

  const byMeal: Record<string, Totals> = Object.fromEntries(MEALS.map((m) => [m, emptyTotals()]));
  const total = emptyTotals();

  for (const e of entries) {
    const bucket = byMeal[e.meal_type] ?? emptyTotals();
    for (const t of [bucket, total]) {
      t.calories += e.calories;
      t.protein += e.protein;
      t.carbs += e.carbs;
      t.fat += e.fat;
      t.fiber += e.fiber;
      t.sugar += e.sugar;
      t.sodium += e.sodium;
      t.count += 1;
    }
  }

    res.status(200).json({ date, total, byMeal });
  } catch (err) {
    console.error("[api/summary] query error:", err);
    res.status(500).json({ error: "Failed to load summary" });
  }
}
