import type { NextApiRequest, NextApiResponse } from "next";
import { getAuthUser } from "@/lib/get-user";
import { isValidCalendarDate } from "@/lib/time";
import { isWeightUnit, type WeightUnit } from "@/lib/units";
import { getWorkoutMuscleProgress } from "@/lib/workout-stats";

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

  const daysParam = typeof req.query.days === "string" ? req.query.days : undefined;
  let days = 7;
  if (daysParam !== undefined) {
    if (!/^\d+$/.test(daysParam)) {
      res.status(422).json({ error: "days must be an integer between 1 and 180" });
      return;
    }
    const n = Number(daysParam);
    if (n < 1 || n > 180) {
      res.status(422).json({ error: "days must be between 1 and 180" });
      return;
    }
    days = n;
  }

  const dateParam = typeof req.query.date === "string" ? req.query.date : undefined;
  if (dateParam !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam) || !isValidCalendarDate(dateParam))) {
    res.status(422).json({ error: "date must be a valid YYYY-MM-DD calendar date" });
    return;
  }

  try {
    const displayUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";
    const progress = await getWorkoutMuscleProgress(
      user.id,
      displayUnit,
      user.timezone,
      dateParam,
      days,
    );

    res.status(200).json({ progress });
  } catch (error) {
    console.error("Error in workouts/progress handler:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
