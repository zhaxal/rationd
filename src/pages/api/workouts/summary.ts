import type { NextApiRequest, NextApiResponse } from "next";
import { getAuthUser } from "@/lib/get-user";
import { isWeightUnit, type WeightUnit } from "@/lib/units";
import { getWorkoutMacroSummary } from "@/lib/workout-stats";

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

  const daysRaw = typeof req.query.days === "string" ? parseInt(req.query.days, 10) : 30;
  const days = Number.isFinite(daysRaw) ? Math.min(365, Math.max(1, daysRaw)) : 30;
  const displayUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";

  try {
    const summary = await getWorkoutMacroSummary(user.id, days, displayUnit, user.timezone);
    res.status(200).json({ summary });
  } catch (error) {
    console.error("Error in workouts/summary handler:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
