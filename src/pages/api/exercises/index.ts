import type { NextApiRequest, NextApiResponse } from "next";
import { db, likeContains } from "@/database";
import { DEFAULT_EXERCISES, lookupMuscleGroup } from "@/lib/default-exercises";
import { getAuthUser } from "@/lib/get-user";
import { dayBoundsInTz, todayInTz } from "@/lib/time";
import { isWeightUnit, type WeightUnit } from "@/lib/units";
import { getExerciseSummariesBatch } from "@/lib/workout-stats";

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
    const query = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const muscle = typeof req.query.muscle === "string" ? req.query.muscle.trim() : "";
    const includeSummary = req.query.includeSummary !== "0" && req.query.includeSummary !== "false";
    const displayUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";

    let q = db
      .selectFrom("exercise")
      .selectAll()
      .where("user_id", "=", user.id)
      .orderBy("updated_at", "desc");

    if (query) {
      q = q.where(likeContains("name", query));
    }

    const allUserExercises = await q.execute();

    const resolvedUserExercises = allUserExercises
      .map((ex) => ({
        ...ex,
        resolvedMuscleGroup: ex.muscle_group || lookupMuscleGroup(ex.name) || "Other",
      }))
      .filter((ex) => !muscle || muscle === "All" || ex.resolvedMuscleGroup === muscle)
      .slice(0, 100);

    const summaries = includeSummary
      ? await getExerciseSummariesBatch(
          user.id,
          resolvedUserExercises,
          dayBoundsInTz(todayInTz(user.timezone), user.timezone).end,
          displayUnit,
          user.timezone,
        )
      : {};

    const filteredUserExercises = resolvedUserExercises.map((ex) => ({
      id: ex.id,
      name: ex.name,
      normalized: ex.normalized,
      muscleGroup: ex.resolvedMuscleGroup,
      isCustom: true,
      summary: summaries[ex.id] ?? null,
    }));

    const seenNormalized = new Set(allUserExercises.map((e) => e.normalized));

    const filteredDefaults = DEFAULT_EXERCISES.filter((def) => {
      if (seenNormalized.has(def.normalized)) return false;
      if (query && !def.name.toLowerCase().includes(query) && !def.normalized.includes(query)) {
        return false;
      }
      if (muscle && muscle !== "All" && def.muscleGroup !== muscle) {
        return false;
      }
      return true;
    }).map((def) => ({
      id: `catalog_${def.normalized}`,
      name: def.name,
      normalized: def.normalized,
      muscleGroup: def.muscleGroup,
      equipment: def.equipment,
      isCustom: false,
      summary: null,
    }));

    res.status(200).json({ exercises: [...filteredUserExercises, ...filteredDefaults] });
  } catch (err) {
    console.error("Error in exercises GET handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
