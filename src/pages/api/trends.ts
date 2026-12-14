import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { getAuthUser } from "@/lib/get-user";
import {
  dayBoundsInTz,
  isValidCalendarDate,
  localDateInTz,
  shiftCalendarDate,
  todayInTz,
} from "@/lib/time";
import { BODY_WEIGHT_DECIMALS, fromKg, isWeightUnit, type WeightUnit } from "@/lib/units";

const MAX_SPAN_DAYS = 3660;

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00.000Z`);
  const b = Date.parse(`${to}T00:00:00.000Z`);
  return Math.round((b - a) / 86_400_000) + 1;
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

  try {
    const tz = user.timezone;
  const today = todayInTz(tz);
  const fromParam = typeof req.query.from === "string" ? req.query.from : null;
  const toParam = typeof req.query.to === "string" ? req.query.to : null;
  const daysParam = typeof req.query.days === "string" ? req.query.days : null;

  let from: string;
  let to: string;

  if (fromParam || toParam) {
    if (
      !fromParam ||
      !isValidCalendarDate(fromParam) ||
      (toParam && !isValidCalendarDate(toParam))
    ) {
      res.status(422).json({ error: "from and to must be valid YYYY-MM-DD calendar dates" });
      return;
    }
    from = fromParam;
    to = toParam ?? today;
    if (from > to) {
      res.status(422).json({ error: "from must not be after to" });
      return;
    }
  } else if (daysParam === "all") {
    const [firstEntry, firstWeight] = await Promise.all([
      db
        .selectFrom("food_entry")
        .select("consumed_at")
        .where("user_id", "=", user.id)
        .orderBy("consumed_at", "asc")
        .limit(1)
        .executeTakeFirst(),
      db
        .selectFrom("weight_log")
        .select("logged_at")
        .where("user_id", "=", user.id)
        .orderBy("logged_at", "asc")
        .limit(1)
        .executeTakeFirst(),
    ]);
    const candidates = [
      firstEntry ? localDateInTz(firstEntry.consumed_at, tz) : null,
      firstWeight ? localDateInTz(firstWeight.logged_at, tz) : null,
    ].filter((d): d is string => d !== null);
    from = candidates.length ? candidates.sort()[0] : today;
    to = today;
    if (from > to) from = to;
  } else {
    const n = Number(daysParam);
    const days = Number.isInteger(n) && n >= 1 && n <= MAX_SPAN_DAYS ? n : 30;
    to = today;
    from = shiftCalendarDate(to, -(days - 1));
  }

  if (daysBetween(from, to) > MAX_SPAN_DAYS) {
    from = shiftCalendarDate(to, -(MAX_SPAN_DAYS - 1));
  }

  const dates: string[] = [];
  for (let d = from; d <= to; d = shiftCalendarDate(d, 1)) {
    dates.push(d);
  }

  const start = dayBoundsInTz(from, tz).start.toISOString();
  const end = dayBoundsInTz(to, tz).end.toISOString();

  const [entries, weightLogs] = await Promise.all([
    db
      .selectFrom("food_entry")
      .selectAll()
      .where("user_id", "=", user.id)
      .where("consumed_at", ">=", start)
      .where("consumed_at", "<", end)
      .execute(),
    db
      .selectFrom("weight_log")
      .selectAll()
      .where("user_id", "=", user.id)
      .where("logged_at", ">=", start)
      .where("logged_at", "<", end)
      .orderBy("logged_at", "asc")
      .execute(),
  ]);

  const byDate: Record<
    string,
    {
      calories: number;
      protein: number;
      carbs: number;
      fat: number;
      fiber: number;
      sugar: number;
      sodium: number;
      count: number;
    }
  > = {};
  for (const d of dates) {
    byDate[d] = {
      calories: 0,
      protein: 0,
      carbs: 0,
      fat: 0,
      fiber: 0,
      sugar: 0,
      sodium: 0,
      count: 0,
    };
  }

  const meals: Record<string, { calories: number; count: number }> = {
    breakfast: { calories: 0, count: 0 },
    lunch: { calories: 0, count: 0 },
    dinner: { calories: 0, count: 0 },
    snack: { calories: 0, count: 0 },
  };

  for (const e of entries) {
    const date = localDateInTz(e.consumed_at, tz);
    const day = byDate[date];
    if (!day) continue;
    day.calories += e.calories;
    day.protein += e.protein;
    day.carbs += e.carbs;
    day.fat += e.fat;
    day.fiber += e.fiber;
    day.sugar += e.sugar;
    day.sodium += e.sodium;
    day.count += 1;

    const bucket = meals[e.meal_type];
    if (bucket) {
      bucket.calories += e.calories;
      bucket.count += 1;
    }
  }

  const nutrition = dates.map((date) => ({ date, ...byDate[date] }));
  const displayUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";

  const weightByDate: Record<string, number> = {};
  for (const w of weightLogs) {
    weightByDate[localDateInTz(w.logged_at, tz)] = fromKg(
      w.weight,
      displayUnit,
      BODY_WEIGHT_DECIMALS,
    );
  }
  const weight = Object.entries(weightByDate)
    .map(([date, value]) => ({ date, value }))
    .sort((a, b) => a.date.localeCompare(b.date));

    res.status(200).json({ days: dates.length, from, to, nutrition, weight, meals });
  } catch (error) {
    console.error("Error in trends handler:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
