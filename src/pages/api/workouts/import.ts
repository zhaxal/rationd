import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { getAuthUser } from "@/lib/get-user";
import { isValidCalendarDate, todayInTz } from "@/lib/time";
import { isWeightUnit, type WeightUnit } from "@/lib/units";
import { parseMultiWorkoutMarkdown, parseWorkoutNote } from "@/lib/workout-parser";
import { upsertWorkoutForDay, WorkoutValidationError } from "@/lib/workout-stats";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    res.status(405).end(`Method ${req.method} Not Allowed`);
    return;
  }

  const user = await getAuthUser(req);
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
    const b = body as Record<string, unknown>;
    const userUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";

    let itemsToImport: Array<{ date: string; title: string; rawNote: string }> = [];

    if (typeof b.markdown === "string" && b.markdown.trim()) {
      if (b.markdown.length > 500_000) {
        res.status(422).json({ error: "markdown exceeds 500,000 characters" });
        return;
      }
      itemsToImport = parseMultiWorkoutMarkdown(b.markdown, userUnit, todayInTz(user.timezone)).map(
        (p) => ({
          date: p.date,
          title: p.title,
          rawNote: p.rawNote,
        }),
      );
    } else if (Array.isArray(b.workouts)) {
      if (b.workouts.length > 365) {
        res.status(422).json({ error: "Cannot import more than 365 workouts at once" });
        return;
      }
      for (const raw of b.workouts) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          res.status(422).json({ error: "Invalid workout entry" });
          return;
        }
        const w = raw as Record<string, unknown>;
        if (typeof w.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(w.date) || !isValidCalendarDate(w.date)) {
          res.status(422).json({ error: "Each workout must have a valid YYYY-MM-DD date" });
          return;
        }
        if (typeof w.note !== "string" || !w.note.trim() || w.note.length > 50_000) {
          res.status(422).json({ error: "Each workout requires a non-empty note" });
          return;
        }
        itemsToImport.push({
          date: w.date,
          title: typeof w.title === "string" ? w.title.slice(0, 200) : "Workout",
          rawNote: w.note,
        });
      }
    } else {
      res.status(422).json({ error: "Must provide either markdown or workouts array" });
      return;
    }

    if (itemsToImport.length === 0) {
      res.status(400).json({ error: "No valid workouts found in input" });
      return;
    }
    if (itemsToImport.length > 365) {
      res.status(422).json({ error: "Cannot import more than 365 workouts at once" });
      return;
    }

    const parsedPreviews = itemsToImport.map((item) => {
      const parsed = parseWorkoutNote(item.rawNote, userUnit);
      const totalSets = parsed.exercises.reduce((acc, e) => acc + e.sets.length, 0);
      return {
        date: item.date,
        title: parsed.title !== "Workout" ? parsed.title : item.title,
        rawNote: item.rawNote,
        exercisesCount: parsed.exercises.length,
        setsCount: totalSets,
        exerciseNames: parsed.exercises.map((e) => e.name),
      };
    });

    if (b.dryRun === true) {
      res.status(200).json({
        dryRun: true,
        totalWorkouts: parsedPreviews.length,
        totalExercises: parsedPreviews.reduce((acc, p) => acc + p.exercisesCount, 0),
        totalSets: parsedPreviews.reduce((acc, p) => acc + p.setsCount, 0),
        workouts: parsedPreviews,
      });
      return;
    }

    const overwrite = b.overwrite !== false;
    const results = await db.transaction().execute(async (trx) => {
      let createdCount = 0;
      let updatedCount = 0;

      for (const item of itemsToImport) {
        const resUpsert = await upsertWorkoutForDay(trx, user.id, {
          date: item.date,
          title: item.title,
          rawNote: item.rawNote,
          source: "import",
          timezone: user.timezone,
          defaultUnit: userUnit,
          overwrite,
        });
        if (resUpsert.status === "created") createdCount++;
        else if (resUpsert.status === "updated") updatedCount++;
      }

      return { createdCount, updatedCount };
    });

    res.status(200).json({
      ok: true,
      created: results.createdCount,
      updated: results.updatedCount,
      total: results.createdCount + results.updatedCount,
    });
    return;
  } catch (error) {
    if (error instanceof WorkoutValidationError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error("Error in workouts/import handler:", error);
    res.status(500).json({ error: "Internal Server Error" });
    return;
  }
}
