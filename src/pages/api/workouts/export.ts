import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { lookupMuscleGroup } from "@/lib/default-exercises";
import { getAuthUser } from "@/lib/get-user";
import { dayBoundsInTz, isValidCalendarDate, localDateInTz } from "@/lib/time";
import { fromKg, isWeightUnit, type WeightUnit } from "@/lib/units";
import { generateObsidianExport } from "@/lib/workout-parser";
import { loadSerializedWorkoutsBatch } from "@/lib/workout-stats";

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
    const format = req.query.format === "json" ? "json" : "markdown";
    const startDate = typeof req.query.startDate === "string" ? req.query.startDate : null;
    const endDate = typeof req.query.endDate === "string" ? req.query.endDate : null;
    const displayUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";

    if ((startDate && !isValidCalendarDate(startDate)) || (endDate && !isValidCalendarDate(endDate))) {
      res.status(422).json({ error: "startDate and endDate must be valid YYYY-MM-DD calendar dates" });
      return;
    }
    if (startDate && endDate && startDate > endDate) {
      res.status(422).json({ error: "startDate must not be after endDate" });
      return;
    }

    let q = db
      .selectFrom("workout")
      .select("id")
      .where("user_id", "=", user.id)
      .orderBy("date", "desc");

    if (startDate) q = q.where("date", ">=", dayBoundsInTz(startDate, user.timezone).start.toISOString());
    if (endDate) q = q.where("date", "<", dayBoundsInTz(endDate, user.timezone).end.toISOString());

    const rows = await q.execute();
    const workouts = await loadSerializedWorkoutsBatch(
      db,
      rows.map((r) => r.id),
    );

  const stamp = new Date().toISOString().slice(0, 10);

  if (format === "markdown") {
    const markdownContent = generateObsidianExport(
      workouts.map((w) => ({
        date: localDateInTz(w.date, user.timezone),
        title: w.title,
        rawNote: w.rawNote,
      })),
    );
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="workouts-export-${stamp}.md"`);
    res.status(200).send(markdownContent);
    return;
  }

  const structured = workouts.map((w) => ({
    id: w.id,
    date: localDateInTz(w.date, user.timezone),
    title: w.title,
    rawNote: w.rawNote,
    notes: w.notes,
    source: w.source,
    createdAt: w.createdAt,
    exercises: w.exercises.map((we) => ({
      name: we.exercise.name,
      muscleGroup: we.exercise.muscleGroup ?? lookupMuscleGroup(we.exercise.name) ?? null,
      notes: we.notes,
      sets: we.sets.map((s) => ({
        setNumber: s.setNumber,
        weight: fromKg(s.weight, displayUnit),
        weightKg: s.weight,
        unit: displayUnit,
        reps: s.reps,
        isWarmup: s.isWarmup,
        isBodyweight: s.isBodyweight,
        rpe: s.rpe,
        notes: s.notes,
      })),
    })),
  }));

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="workouts-export-${stamp}.json"`);
  res.status(200).send(JSON.stringify({ exportedAt: new Date().toISOString(), workouts: structured }, null, 2));
  } catch (err) {
    console.error("Error in workouts/export GET handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
