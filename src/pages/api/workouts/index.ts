import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { checkSameOriginCsrf, getAuthUser } from "@/lib/get-user";
import { dayBoundsInTz, isValidCalendarDate } from "@/lib/time";
import { isWeightUnit, type WeightUnit } from "@/lib/units";
import {
  getExerciseSummariesBatch,
  loadSerializedWorkout,
  upsertWorkoutForDay,
  WorkoutValidationError,
} from "@/lib/workout-stats";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { method } = req;
  if (!checkSameOriginCsrf(req, res)) return;
  const user = await getAuthUser(req, res);
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const displayUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";

  switch (method) {
    case "GET": {
      try {
        const dateParam = typeof req.query.date === "string" ? req.query.date : "";
        if (!dateParam) {
          res.status(400).json({ error: "date parameter is required (YYYY-MM-DD)" });
          return;
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam) || !isValidCalendarDate(dateParam)) {
          res.status(422).json({ error: "date must be a valid YYYY-MM-DD calendar date" });
          return;
        }

        const { start, end } = dayBoundsInTz(dateParam, user.timezone);
        const row = await db
          .selectFrom("workout")
          .select(["id", "date"])
          .where("user_id", "=", user.id)
          .where("date", ">=", start.toISOString())
          .where("date", "<", end.toISOString())
          .orderBy("created_at", "desc")
          .executeTakeFirst();

        const workout = row ? await loadSerializedWorkout(db, row.id) : null;
        const exerciseStats: Record<string, unknown> = {};

        if (workout && workout.exercises.length > 0) {
          const summaries = await getExerciseSummariesBatch(
            user.id,
            workout.exercises.map((we) => we.exercise),
            new Date(workout.date),
            displayUnit,
            user.timezone,
          );
          for (const we of workout.exercises) {
            const s = summaries[we.exerciseId];
            if (s) exerciseStats[we.exercise.normalized] = s;
          }
        }

        res.status(200).json({ workout, exerciseStats });
        return;
      } catch (error) {
        console.error("Error in workouts GET handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    case "POST": {
      try {
        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          res.status(400).json({ error: "Invalid JSON body" });
          return;
        }
        const b = body as Record<string, unknown>;
        const date = typeof b.date === "string" ? b.date : "";
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isValidCalendarDate(date)) {
          res.status(422).json({ error: "date must be a valid YYYY-MM-DD calendar date" });
          return;
        }
        const rawNote = typeof b.rawNote === "string" ? b.rawNote : "";
        if (!rawNote.trim()) {
          res.status(422).json({ error: "rawNote cannot be empty" });
          return;
        }
        if (rawNote.length > 50_000) {
          res.status(422).json({ error: "rawNote exceeds 50,000 characters" });
          return;
        }
        const title = typeof b.title === "string" ? b.title.slice(0, 200) : undefined;
        const source = b.source === "mcp" ? "mcp" : "ui";

        const { workout: savedWorkout } = await db.transaction().execute((trx) =>
          upsertWorkoutForDay(trx, user.id, {
            date,
            title,
            rawNote,
            source,
            timezone: user.timezone,
            defaultUnit: displayUnit,
          }),
        );

        const exerciseStats: Record<string, unknown> = {};
        if (savedWorkout && savedWorkout.exercises.length > 0) {
          const summaries = await getExerciseSummariesBatch(
            user.id,
            savedWorkout.exercises.map((we) => we.exercise),
            new Date(savedWorkout.date),
            displayUnit,
            user.timezone,
          );
          for (const we of savedWorkout.exercises) {
            const s = summaries[we.exerciseId];
            if (s) exerciseStats[we.exercise.normalized] = s;
          }
        }

        res.status(200).json({ workout: savedWorkout, exerciseStats });
        return;
      } catch (error) {
        if (error instanceof WorkoutValidationError) {
          res.status(error.status).json({ error: error.message });
          return;
        }
        console.error("Error in workouts POST handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    case "DELETE": {
      try {
        const id = typeof req.query.id === "string" ? req.query.id : "";
        const dateParam = typeof req.query.date === "string" ? req.query.date : "";

        if (!id && !dateParam) {
          res.status(400).json({ error: "id or date parameter is required" });
          return;
        }

        if (id) {
          const deleted = await db
            .deleteFrom("workout")
            .where("id", "=", id)
            .where("user_id", "=", user.id)
            .returning("id")
            .executeTakeFirst();
          if (!deleted) {
            res.status(404).json({ error: "Workout not found" });
            return;
          }
          res.status(200).json({ ok: true });
          return;
        }

        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam) || !isValidCalendarDate(dateParam)) {
          res.status(422).json({ error: "date must be a valid YYYY-MM-DD calendar date" });
          return;
        }
        const { start, end } = dayBoundsInTz(dateParam, user.timezone);
        const deleted = await db
          .deleteFrom("workout")
          .where("user_id", "=", user.id)
          .where("date", ">=", start.toISOString())
          .where("date", "<", end.toISOString())
          .returning("id")
          .execute();
        if (deleted.length === 0) {
          res.status(404).json({ error: "Workout not found" });
          return;
        }
        res.status(200).json({ ok: true });
        return;
      } catch (error) {
        console.error("Error in workouts DELETE handler:", error);
        res.status(500).json({ error: "Internal Server Error" });
        return;
      }
    }

    default:
      res.setHeader("Allow", ["GET", "POST", "DELETE"]);
      res.status(405).end(`Method ${method} Not Allowed`);
  }
}
