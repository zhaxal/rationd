import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { getAuthUser } from "@/lib/get-user";
import { localDateInTz } from "@/lib/time";
import { fromKg, isWeightUnit, type WeightUnit } from "@/lib/units";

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
    const rawLimit = typeof req.query.limit === "string" ? parseInt(req.query.limit, 10) : 1000;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 2000) : 1000;
    const displayUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";

    const workouts = await db
      .selectFrom("workout")
      .select(["id", "date", "title"])
      .where("user_id", "=", user.id)
      .orderBy("date", "desc")
      .limit(limit)
      .execute();

    const wIds = workouts.map((w) => w.id);
    const sets =
      wIds.length > 0
        ? await db
            .selectFrom("workout_exercise as we")
            .innerJoin("workout_set as ws", "ws.workout_exercise_id", "we.id")
            .select(["we.workout_id", "ws.weight", "ws.reps", "ws.is_warmup"])
            .where("we.workout_id", "in", wIds)
            .execute()
        : [];

    const aggByWorkout = new Map<string, { setsCount: number; volumeKg: number }>();
    for (const s of sets) {
      if (s.is_warmup) continue;
      const cur = aggByWorkout.get(s.workout_id) ?? { setsCount: 0, volumeKg: 0 };
      cur.setsCount += 1;
      cur.volumeKg += Math.max(0, s.weight) * s.reps;
      aggByWorkout.set(s.workout_id, cur);
    }

    const sessions = workouts.map((w) => {
      const agg = aggByWorkout.get(w.id) ?? { setsCount: 0, volumeKg: 0 };
      return {
        id: w.id,
        date: localDateInTz(w.date, user.timezone),
        title: w.title || "Workout",
        setsCount: agg.setsCount,
        volume: fromKg(agg.volumeKg, displayUnit),
      };
    });

    res.status(200).json({ sessions });
  } catch (err) {
    console.error("Error in workouts/dates GET handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
