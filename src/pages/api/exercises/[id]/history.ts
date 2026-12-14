import type { NextApiRequest, NextApiResponse } from "next";
import { getAuthUser } from "@/lib/get-user";
import { isWeightUnit, type WeightUnit } from "@/lib/units";
import { getExerciseFullHistory } from "@/lib/workout-stats";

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
    const id = typeof req.query.id === "string" ? req.query.id : "";
    const displayUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";
    const history = id ? await getExerciseFullHistory(user.id, id, displayUnit, user.timezone) : null;

    if (!history) {
      res.status(404).json({ error: "Exercise not found" });
      return;
    }

    res.status(200).json(history);
  } catch (error) {
    console.error("Error in exercises/[id]/history handler:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
