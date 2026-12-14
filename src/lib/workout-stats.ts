import type { Kysely } from "kysely";
import { db, isUniqueConstraintError } from "@/database";
import type { DB } from "@/types/db";
import { generateId } from "./get-user";
import { lookupMuscleGroup } from "./default-exercises";
import {
  MUSCLE_REGIONS,
  MUSCLE_REGION_META,
  lookupMuscleRegion,
  type MuscleRegionId,
} from "./muscle-regions";
import {
  dayBoundsInTz,
  localDateInTz,
  shiftCalendarDate,
  todayInTz,
  zonedWallToUtc,
} from "./time";
import { fromKg, toKg, type WeightUnit } from "./units";
import { calculate1RM, parseWorkoutNote, type ParsedWorkout } from "./workout-parser";

export interface SerializedWorkoutSet {
  id: string;
  workoutExerciseId: string;
  setNumber: number;
  weight: number;
  unit: string;
  reps: number;
  isWarmup: boolean;
  isBodyweight: boolean;
  rpe: number | null;
  notes: string | null;
  createdAt: string;
}

export interface SerializedWorkoutExercise {
  id: string;
  workoutId: string;
  exerciseId: string;
  order: number;
  notes: string | null;
  exercise: {
    id: string;
    userId: string;
    name: string;
    normalized: string;
    muscleGroup: string | null;
    createdAt: string;
    updatedAt: string;
  };
  sets: SerializedWorkoutSet[];
}

export interface SerializedWorkout {
  id: string;
  userId: string;
  date: string;
  title: string;
  rawNote: string;
  notes: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
  exercises: SerializedWorkoutExercise[];
}

export function formatSetSummary(
  s: {
    weight: number;
    unit?: string;
    reps: number;
    isBodyweight?: boolean;
    isWarmup?: boolean;
    rpe?: number | null;
  },
  displayUnit: WeightUnit,
  opts?: { weightIsKg?: boolean; includeTags?: boolean },
): string {
  const w = opts?.weightIsKg === false ? s.weight : fromKg(s.weight, displayUnit);
  let loadLabel: string;
  if (s.isBodyweight) {
    if (w > 0) loadLabel = `+${w}${displayUnit}`;
    else if (w < 0) loadLabel = `${w}${displayUnit}`;
    else loadLabel = "BW";
  } else {
    loadLabel = `${w}${displayUnit}`;
  }
  let text = `${loadLabel} × ${s.reps}`;
  if (opts?.includeTags) {
    if (s.isWarmup) text += " (warmup)";
    if (s.rpe != null) text += ` @${s.rpe}`;
  }
  return text;
}

export async function loadSerializedWorkout(
  executor: Kysely<DB>,
  workoutId: string,
): Promise<SerializedWorkout | null> {
  const workout = await executor
    .selectFrom("workout")
    .selectAll()
    .where("id", "=", workoutId)
    .executeTakeFirst();
  if (!workout) return null;

  const wes = await executor
    .selectFrom("workout_exercise as we")
    .innerJoin("exercise as e", "e.id", "we.exercise_id")
    .select([
      "we.id as we_id",
      "we.workout_id as we_workout_id",
      "we.exercise_id as we_exercise_id",
      "we.sort_order as we_sort_order",
      "we.notes as we_notes",
      "e.id as ex_id",
      "e.user_id as ex_user_id",
      "e.name as ex_name",
      "e.normalized as ex_normalized",
      "e.muscle_group as ex_muscle_group",
      "e.created_at as ex_created_at",
      "e.updated_at as ex_updated_at",
    ])
    .where("we.workout_id", "=", workoutId)
    .orderBy("we.sort_order", "asc")
    .execute();

  const weIds = wes.map((w) => w.we_id);
  const sets =
    weIds.length > 0
      ? await executor
          .selectFrom("workout_set")
          .selectAll()
          .where("workout_exercise_id", "in", weIds)
          .orderBy("set_number", "asc")
          .execute()
      : [];

  const setsByWe = new Map<string, SerializedWorkoutSet[]>();
  for (const s of sets) {
    const item: SerializedWorkoutSet = {
      id: s.id,
      workoutExerciseId: s.workout_exercise_id,
      setNumber: s.set_number,
      weight: s.weight,
      unit: s.unit,
      reps: s.reps,
      isWarmup: Boolean(s.is_warmup),
      isBodyweight: Boolean(s.is_bodyweight),
      rpe: s.rpe,
      notes: s.notes,
      createdAt: s.created_at,
    };
    const arr = setsByWe.get(s.workout_exercise_id);
    if (arr) arr.push(item);
    else setsByWe.set(s.workout_exercise_id, [item]);
  }

  return {
    id: workout.id,
    userId: workout.user_id,
    date: workout.date,
    title: workout.title,
    rawNote: workout.raw_note,
    notes: workout.notes,
    source: workout.source,
    createdAt: workout.created_at,
    updatedAt: workout.updated_at,
    exercises: wes.map((w) => ({
      id: w.we_id,
      workoutId: w.we_workout_id,
      exerciseId: w.we_exercise_id,
      order: w.we_sort_order,
      notes: w.we_notes,
      exercise: {
        id: w.ex_id,
        userId: w.ex_user_id,
        name: w.ex_name,
        normalized: w.ex_normalized,
        muscleGroup: w.ex_muscle_group,
        createdAt: w.ex_created_at,
        updatedAt: w.ex_updated_at,
      },
      sets: setsByWe.get(w.we_id) ?? [],
    })),
  };
}

export async function loadSerializedWorkoutsBatch(
  executor: Kysely<DB>,
  workoutIds: string[],
): Promise<SerializedWorkout[]> {
  if (workoutIds.length === 0) return [];
  const workouts = await executor
    .selectFrom("workout")
    .selectAll()
    .where("id", "in", workoutIds)
    .execute();
  if (workouts.length === 0) return [];

  const foundIds = workouts.map((w) => w.id);
  const wes = await executor
    .selectFrom("workout_exercise as we")
    .innerJoin("exercise as e", "e.id", "we.exercise_id")
    .select([
      "we.id as we_id",
      "we.workout_id as we_workout_id",
      "we.exercise_id as we_exercise_id",
      "we.sort_order as we_sort_order",
      "we.notes as we_notes",
      "e.id as ex_id",
      "e.user_id as ex_user_id",
      "e.name as ex_name",
      "e.normalized as ex_normalized",
      "e.muscle_group as ex_muscle_group",
      "e.created_at as ex_created_at",
      "e.updated_at as ex_updated_at",
    ])
    .where("we.workout_id", "in", foundIds)
    .orderBy("we.sort_order", "asc")
    .execute();

  const weIds = wes.map((w) => w.we_id);
  const sets =
    weIds.length > 0
      ? await executor
          .selectFrom("workout_set")
          .selectAll()
          .where("workout_exercise_id", "in", weIds)
          .orderBy("set_number", "asc")
          .execute()
      : [];

  const setsByWe = new Map<string, SerializedWorkoutSet[]>();
  for (const s of sets) {
    const item: SerializedWorkoutSet = {
      id: s.id,
      workoutExerciseId: s.workout_exercise_id,
      setNumber: s.set_number,
      weight: s.weight,
      unit: s.unit,
      reps: s.reps,
      isWarmup: Boolean(s.is_warmup),
      isBodyweight: Boolean(s.is_bodyweight),
      rpe: s.rpe,
      notes: s.notes,
      createdAt: s.created_at,
    };
    const arr = setsByWe.get(s.workout_exercise_id);
    if (arr) arr.push(item);
    else setsByWe.set(s.workout_exercise_id, [item]);
  }

  const wesByWorkout = new Map<string, SerializedWorkoutExercise[]>();
  for (const w of wes) {
    const item: SerializedWorkoutExercise = {
      id: w.we_id,
      workoutId: w.we_workout_id,
      exerciseId: w.we_exercise_id,
      order: w.we_sort_order,
      notes: w.we_notes,
      exercise: {
        id: w.ex_id,
        userId: w.ex_user_id,
        name: w.ex_name,
        normalized: w.ex_normalized,
        muscleGroup: w.ex_muscle_group,
        createdAt: w.ex_created_at,
        updatedAt: w.ex_updated_at,
      },
      sets: setsByWe.get(w.we_id) ?? [],
    };
    const arr = wesByWorkout.get(w.we_workout_id);
    if (arr) arr.push(item);
    else wesByWorkout.set(w.we_workout_id, [item]);
  }

  const byId = new Map<string, SerializedWorkout>();
  for (const workout of workouts) {
    byId.set(workout.id, {
      id: workout.id,
      userId: workout.user_id,
      date: workout.date,
      title: workout.title,
      rawNote: workout.raw_note,
      notes: workout.notes,
      source: workout.source,
      createdAt: workout.created_at,
      updatedAt: workout.updated_at,
      exercises: wesByWorkout.get(workout.id) ?? [],
    });
  }

  return workoutIds
    .map((id) => byId.get(id))
    .filter((w): w is SerializedWorkout => w !== undefined);
}

export const MAX_EXERCISES_PER_WORKOUT = 50;
export const MAX_SETS_PER_EXERCISE = 50;

export class WorkoutValidationError extends Error {
  status = 422;
  constructor(message: string) {
    super(message);
    this.name = "WorkoutValidationError";
  }
}

export interface UpsertWorkoutParams {
  date: string;
  title?: string;
  rawNote: string;
  source?: "ui" | "mcp" | "import";
  timezone: string;
  defaultUnit: WeightUnit;
  overwrite?: boolean;
}

export async function upsertWorkoutForDay(
  trx: Kysely<DB>,
  userId: string,
  params: UpsertWorkoutParams,
): Promise<{
  status: "created" | "updated" | "skipped";
  workout: SerializedWorkout | null;
  parsed: ParsedWorkout;
}> {
  const { date, title, rawNote, source, timezone, defaultUnit, overwrite = true } = params;
  const { start, end } = dayBoundsInTz(date, timezone);
  const workoutUtcDate = zonedWallToUtc(date, "12:00:00.000", timezone).toISOString();
  const parsed = parseWorkoutNote(rawNote, defaultUnit);
  if (parsed.exercises.length > MAX_EXERCISES_PER_WORKOUT) {
    throw new WorkoutValidationError(
      `Workout exceeds maximum of ${MAX_EXERCISES_PER_WORKOUT} exercises`,
    );
  }
  for (const ex of parsed.exercises) {
    if (ex.sets.length > MAX_SETS_PER_EXERCISE) {
      throw new WorkoutValidationError(
        `Exercise "${ex.name}" exceeds maximum of ${MAX_SETS_PER_EXERCISE} sets`,
      );
    }
  }
  const resolvedTitle =
    parsed.title && parsed.title !== "Workout" ? parsed.title : title || "Workout";
  const now = new Date().toISOString();

  const existing = await trx
    .selectFrom("workout")
    .selectAll()
    .where("user_id", "=", userId)
    .where("date", ">=", start.toISOString())
    .where("date", "<", end.toISOString())
    .orderBy("created_at", "desc")
    .executeTakeFirst();

  let workoutId: string;
  let status: "created" | "updated" | "skipped";

  if (!existing) {
    workoutId = generateId();
    try {
      await trx
        .insertInto("workout")
        .values({
          id: workoutId,
          user_id: userId,
          date: workoutUtcDate,
          title: resolvedTitle,
          raw_note: rawNote,
          notes: parsed.notes ?? null,
          source: source ?? "ui",
          created_at: now,
          updated_at: now,
        })
        .execute();
      status = "created";
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;
      const raced = await trx
        .selectFrom("workout")
        .selectAll()
        .where("user_id", "=", userId)
        .where("date", ">=", start.toISOString())
        .where("date", "<", end.toISOString())
        .orderBy("created_at", "desc")
        .executeTakeFirst();
      if (!raced) throw err;
      if (!overwrite) return { status: "skipped", workout: null, parsed };
      workoutId = raced.id;
      await trx.deleteFrom("workout_exercise").where("workout_id", "=", workoutId).execute();
      await trx
        .updateTable("workout")
        .set({
          title: resolvedTitle,
          raw_note: rawNote,
          notes: parsed.notes ?? null,
          source: source ?? raced.source,
          updated_at: now,
        })
        .where("id", "=", workoutId)
        .execute();
      status = "updated";
    }
  } else {
    if (!overwrite) {
      return { status: "skipped", workout: null, parsed };
    }
    workoutId = existing.id;
    await trx.deleteFrom("workout_exercise").where("workout_id", "=", workoutId).execute();
    await trx
      .updateTable("workout")
      .set({
        title: resolvedTitle,
        raw_note: rawNote,
        notes: parsed.notes ?? null,
        source: source ?? existing.source,
        updated_at: now,
      })
      .where("id", "=", workoutId)
      .execute();
    status = "updated";
  }

  for (let i = 0; i < parsed.exercises.length; i++) {
    const parsedEx = parsed.exercises[i];
    const inferredMuscle = lookupMuscleGroup(parsedEx.name) ?? null;

    const existingExercise = await trx
      .selectFrom("exercise")
      .selectAll()
      .where("user_id", "=", userId)
      .where("normalized", "=", parsedEx.normalized)
      .executeTakeFirst();

    let exerciseId: string;
    if (existingExercise) {
      exerciseId = existingExercise.id;
      await trx
        .updateTable("exercise")
        .set({
          name: parsedEx.name,
          updated_at: now,
          ...(existingExercise.muscle_group ? {} : { muscle_group: inferredMuscle }),
        })
        .where("id", "=", exerciseId)
        .execute();
    } else {
      exerciseId = generateId();
      try {
        await trx
          .insertInto("exercise")
          .values({
            id: exerciseId,
            user_id: userId,
            name: parsedEx.name,
            normalized: parsedEx.normalized,
            muscle_group: inferredMuscle,
            created_at: now,
            updated_at: now,
          })
          .execute();
      } catch (err) {
        if (!isUniqueConstraintError(err)) throw err;
        const racedEx = await trx
          .selectFrom("exercise")
          .select(["id", "muscle_group"])
          .where("user_id", "=", userId)
          .where("normalized", "=", parsedEx.normalized)
          .executeTakeFirst();
        if (!racedEx) throw err;
        exerciseId = racedEx.id;
      }
    }

    const weId = generateId();
    await trx
      .insertInto("workout_exercise")
      .values({
        id: weId,
        workout_id: workoutId,
        exercise_id: exerciseId,
        sort_order: i,
        notes: parsedEx.notes ?? null,
      })
      .execute();

    if (parsedEx.sets.length > 0) {
      await trx
        .insertInto("workout_set")
        .values(
          parsedEx.sets.map((s) => ({
            id: generateId(),
            workout_exercise_id: weId,
            set_number: s.setNumber,
            weight: toKg(s.weight, s.unit),
            unit: s.unit,
            reps: s.reps,
            is_warmup: s.isWarmup ? 1 : 0,
            is_bodyweight: s.isBodyweight ? 1 : 0,
            rpe: s.rpe ?? null,
            notes: s.notes ?? null,
            created_at: now,
          })),
        )
        .execute();
    }
  }

  const workout = await loadSerializedWorkout(trx, workoutId);
  return { status, workout, parsed };
}

export interface ExerciseSummaryStats {
  exerciseId: string;
  exerciseName: string;
  normalized: string;
  lastPerformance?: string;
  lastDate?: string;
  bestWeightKg: number;
  best1RMKg: number;
  totalSetsLogged: number;
}

interface LogSummaryItem {
  workoutDate: string;
  sets: Array<{
    weight: number;
    reps: number;
    isWarmup: boolean;
    isBodyweight: boolean;
  }>;
}

function formatSummaryFromLogs(
  exercise: { id: string; name: string; normalized: string },
  logs: LogSummaryItem[],
  displayUnit: WeightUnit,
  timezone: string,
): ExerciseSummaryStats {
  let bestWeightKg = 0;
  let best1RMKg = 0;
  let totalSetsLogged = 0;

  for (const log of logs) {
    for (const s of log.sets) {
      if (s.isWarmup) continue;
      totalSetsLogged++;
      if (s.weight > bestWeightKg) bestWeightKg = s.weight;
      const est1RM = calculate1RM(s.weight, s.reps);
      if (est1RM > best1RMKg) best1RMKg = est1RM;
    }
  }

  let lastPerformance: string | undefined;
  let lastDate: string | undefined;

  const lastLog = logs.find((l) => l.sets.length > 0);
  if (lastLog) {
    lastDate = localDateInTz(lastLog.workoutDate, timezone);
    const workingSets = lastLog.sets.filter((s) => !s.isWarmup);
    const setsToFormat = workingSets.length > 0 ? workingSets : lastLog.sets;

    const firstWeight = fromKg(setsToFormat[0].weight, displayUnit);
    const allSameWeight = setsToFormat.every(
      (s) =>
        fromKg(s.weight, displayUnit) === firstWeight &&
        s.isBodyweight === setsToFormat[0].isBodyweight,
    );

    if (allSameWeight) {
      const repsList = setsToFormat.map((s) => s.reps).join(", ");
      const weightLabel = setsToFormat[0].isBodyweight
        ? firstWeight > 0
          ? `+${firstWeight}${displayUnit}`
          : firstWeight < 0
            ? `${firstWeight}${displayUnit}`
            : "BW"
        : `${firstWeight}${displayUnit}`;
      lastPerformance = `${weightLabel} × ${repsList}`;
    } else {
      lastPerformance = setsToFormat
        .map((s) => {
          const w = fromKg(s.weight, displayUnit);
          const wLabel = s.isBodyweight
            ? w > 0
              ? `+${w}${displayUnit}`
              : w < 0
                ? `${w}${displayUnit}`
                : "BW"
            : `${w}${displayUnit}`;
          return `${wLabel} × ${s.reps}`;
        })
        .join(", ");
    }
  }

  return {
    exerciseId: exercise.id,
    exerciseName: exercise.name,
    normalized: exercise.normalized,
    lastPerformance,
    lastDate,
    bestWeightKg,
    best1RMKg,
    totalSetsLogged,
  };
}

export async function getExerciseSummariesBatch(
  userId: string,
  exercises: Array<{ id: string; name: string; normalized: string }>,
  beforeDate?: Date,
  displayUnit: WeightUnit = "kg",
  timezone: string = "UTC",
): Promise<Record<string, ExerciseSummaryStats>> {
  if (exercises.length === 0) return {};
  const ids = exercises.map((e) => e.id);

  let q = db
    .selectFrom("workout_exercise as we")
    .innerJoin("workout as w", "w.id", "we.workout_id")
    .select([
      "we.id as we_id",
      "we.exercise_id as exercise_id",
      "w.date as workout_date",
    ])
    .where("we.exercise_id", "in", ids)
    .where("w.user_id", "=", userId)
    .orderBy("w.date", "desc");

  if (beforeDate) {
    q = q.where("w.date", "<", beforeDate.toISOString());
  }

  const wes = await q.execute();
  const weIds = wes.map((w) => w.we_id);
  const sets =
    weIds.length > 0
      ? await db
          .selectFrom("workout_set")
          .selectAll()
          .where("workout_exercise_id", "in", weIds)
          .orderBy("set_number", "asc")
          .execute()
      : [];

  const setsByWe = new Map<string, LogSummaryItem["sets"]>();
  for (const s of sets) {
    const item = {
      weight: s.weight,
      reps: s.reps,
      isWarmup: Boolean(s.is_warmup),
      isBodyweight: Boolean(s.is_bodyweight),
    };
    const arr = setsByWe.get(s.workout_exercise_id);
    if (arr) arr.push(item);
    else setsByWe.set(s.workout_exercise_id, [item]);
  }

  const logsByExercise = new Map<string, LogSummaryItem[]>();
  for (const we of wes) {
    const entry: LogSummaryItem = {
      workoutDate: we.workout_date,
      sets: setsByWe.get(we.we_id) ?? [],
    };
    const arr = logsByExercise.get(we.exercise_id);
    if (arr) arr.push(entry);
    else logsByExercise.set(we.exercise_id, [entry]);
  }

  const out: Record<string, ExerciseSummaryStats> = {};
  for (const ex of exercises) {
    out[ex.id] = formatSummaryFromLogs(
      ex,
      logsByExercise.get(ex.id) ?? [],
      displayUnit,
      timezone,
    );
  }
  return out;
}

export async function getExerciseSummary(
  userId: string,
  exerciseId: string,
  beforeDate: Date = new Date(),
  displayUnit: WeightUnit = "kg",
  timezone: string = "UTC",
): Promise<ExerciseSummaryStats | null> {
  const exercise = await db
    .selectFrom("exercise")
    .select(["id", "name", "normalized"])
    .where("id", "=", exerciseId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (!exercise) return null;

  const map = await getExerciseSummariesBatch(userId, [exercise], beforeDate, displayUnit, timezone);
  return map[exercise.id] ?? null;
}

export async function getExerciseFullHistory(
  userId: string,
  exerciseId: string,
  displayUnit: WeightUnit = "kg",
  timezone: string = "UTC",
) {
  const exercise = await db
    .selectFrom("exercise")
    .selectAll()
    .where("id", "=", exerciseId)
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (!exercise) return null;

  const wes = await db
    .selectFrom("workout_exercise as we")
    .innerJoin("workout as w", "w.id", "we.workout_id")
    .select([
      "we.id as we_id",
      "we.workout_id as workout_id",
      "we.notes as we_notes",
      "w.date as workout_date",
      "w.title as workout_title",
    ])
    .where("we.exercise_id", "=", exerciseId)
    .where("w.user_id", "=", userId)
    .orderBy("w.date", "asc")
    .execute();

  const weIds = wes.map((w) => w.we_id);
  const sets =
    weIds.length > 0
      ? await db
          .selectFrom("workout_set")
          .selectAll()
          .where("workout_exercise_id", "in", weIds)
          .orderBy("set_number", "asc")
          .execute()
      : [];

  const setsByWe = new Map<string, typeof sets>();
  for (const s of sets) {
    const arr = setsByWe.get(s.workout_exercise_id);
    if (arr) arr.push(s);
    else setsByWe.set(s.workout_exercise_id, [s]);
  }

  let bestWeightKg = 0;
  let best1RMKg = 0;
  let totalVolumeKg = 0;

  const sessions = wes.map((log) => {
    let sessionTopWeightKg = 0;
    let sessionTop1RMKg = 0;
    let sessionVolumeKg = 0;
    const logSets = setsByWe.get(log.we_id) ?? [];

    const formattedSets = logSets.map((s) => {
      const isWarmup = Boolean(s.is_warmup);
      const isBodyweight = Boolean(s.is_bodyweight);
      if (!isWarmup) {
        if (s.weight > sessionTopWeightKg) sessionTopWeightKg = s.weight;
        const est1RM = calculate1RM(s.weight, s.reps);
        if (est1RM > sessionTop1RMKg) sessionTop1RMKg = est1RM;
        sessionVolumeKg += Math.max(0, s.weight) * s.reps;
      }
      return {
        id: s.id,
        setNumber: s.set_number,
        weight: fromKg(s.weight, displayUnit),
        weightKg: s.weight,
        unit: displayUnit,
        reps: s.reps,
        isWarmup,
        isBodyweight,
        rpe: s.rpe,
      };
    });

    if (sessionTopWeightKg > bestWeightKg) bestWeightKg = sessionTopWeightKg;
    if (sessionTop1RMKg > best1RMKg) best1RMKg = sessionTop1RMKg;
    totalVolumeKg += sessionVolumeKg;

    return {
      workoutId: log.workout_id,
      date: localDateInTz(log.workout_date, timezone),
      workoutTitle: log.workout_title,
      notes: log.we_notes,
      topWeight: fromKg(sessionTopWeightKg, displayUnit),
      top1RM: fromKg(sessionTop1RMKg, displayUnit),
      volume: fromKg(sessionVolumeKg, displayUnit),
      sets: formattedSets,
    };
  });

  return {
    exercise: {
      id: exercise.id,
      name: exercise.name,
      normalized: exercise.normalized,
      muscleGroup: exercise.muscle_group ?? lookupMuscleGroup(exercise.name) ?? null,
    },
    lifetime: {
      bestWeight: fromKg(bestWeightKg, displayUnit),
      best1RM: fromKg(best1RMKg, displayUnit),
      totalVolume: fromKg(totalVolumeKg, displayUnit),
      totalSessions: sessions.length,
    },
    sessions,
  };
}

export interface MacroWorkoutSummary {
  periodDays: number;
  totalWorkouts: number;
  totalVolume: number;
  totalSets: number;
  totalReps: number;
  displayUnit: WeightUnit;
  muscleGroups: Record<string, { sets: number; percentage: number }>;
  recentWorkouts: Array<{
    id: string;
    date: string;
    title: string;
    exercisesCount: number;
    setsCount: number;
    volume: number;
  }>;
}

export async function getWorkoutMacroSummary(
  userId: string,
  days: number = 30,
  displayUnit: WeightUnit = "kg",
  timezone: string = "UTC",
): Promise<MacroWorkoutSummary> {
  const today = todayInTz(timezone);
  const { end } = dayBoundsInTz(today, timezone);
  const sinceCalDate = shiftCalendarDate(today, -days);
  const since = dayBoundsInTz(sinceCalDate, timezone).start.toISOString();

  const workouts = await db
    .selectFrom("workout")
    .selectAll()
    .where("user_id", "=", userId)
    .where("date", ">=", since)
    .where("date", "<", end.toISOString())
    .orderBy("date", "desc")
    .execute();

  const workoutIds = workouts.map((w) => w.id);
  const wes =
    workoutIds.length > 0
      ? await db
          .selectFrom("workout_exercise as we")
          .innerJoin("exercise as e", "e.id", "we.exercise_id")
          .select([
            "we.id as we_id",
            "we.workout_id as workout_id",
            "e.name as ex_name",
            "e.muscle_group as ex_muscle_group",
          ])
          .where("we.workout_id", "in", workoutIds)
          .execute()
      : [];

  const weIds = wes.map((w) => w.we_id);
  const sets =
    weIds.length > 0
      ? await db
          .selectFrom("workout_set")
          .selectAll()
          .where("workout_exercise_id", "in", weIds)
          .execute()
      : [];

  const setsByWe = new Map<string, typeof sets>();
  for (const s of sets) {
    const arr = setsByWe.get(s.workout_exercise_id);
    if (arr) arr.push(s);
    else setsByWe.set(s.workout_exercise_id, [s]);
  }

  const wesByWorkout = new Map<string, typeof wes>();
  for (const we of wes) {
    const arr = wesByWorkout.get(we.workout_id);
    if (arr) arr.push(we);
    else wesByWorkout.set(we.workout_id, [we]);
  }

  let totalVolumeKg = 0;
  let totalSets = 0;
  let totalReps = 0;
  const muscleSets: Record<string, number> = {};

  const recentWorkouts = workouts.map((w) => {
    let sessionVol = 0;
    let sessionSets = 0;
    const wExercises = wesByWorkout.get(w.id) ?? [];

    for (const we of wExercises) {
      const muscle = we.ex_muscle_group || lookupMuscleGroup(we.ex_name) || "Other";
      for (const s of setsByWe.get(we.we_id) ?? []) {
        if (!s.is_warmup) {
          sessionSets++;
          totalSets++;
          totalReps += s.reps;
          const vol = Math.max(0, s.weight) * s.reps;
          sessionVol += vol;
          totalVolumeKg += vol;
          muscleSets[muscle] = (muscleSets[muscle] || 0) + 1;
        }
      }
    }

    return {
      id: w.id,
      date: localDateInTz(w.date, timezone),
      title: w.title,
      exercisesCount: wExercises.length,
      setsCount: sessionSets,
      volume: fromKg(sessionVol, displayUnit),
    };
  });

  const muscleGroups: Record<string, { sets: number; percentage: number }> = {};
  for (const [group, count] of Object.entries(muscleSets)) {
    muscleGroups[group] = {
      sets: count,
      percentage: totalSets > 0 ? Math.round((count / totalSets) * 100) : 0,
    };
  }

  return {
    periodDays: days,
    totalWorkouts: workouts.length,
    totalVolume: fromKg(totalVolumeKg, displayUnit),
    totalSets,
    totalReps,
    displayUnit,
    muscleGroups,
    recentWorkouts,
  };
}

export type ProgressStatus = "up" | "flat" | "down" | "baseline" | "idle";

export interface ExerciseHistoryPoint {
  date: string;
  topWeight: number;
  top1RM: number;
  volume: number;
  bestReps: number;
  totalReps: number;
}

export interface ExerciseProgressItem {
  exerciseId: string;
  name: string;
  currentSets: number;
  previousSets: number;
  currentTopSet: string | null;
  previousTopSet: string | null;
  current1RM: number | null;
  previous1RM: number | null;
  currentVolume: number;
  previousVolume: number;
  strengthDeltaPct: number | null;
  volumeDeltaPct: number | null;
  strengthStatus: ProgressStatus;
  volumeStatus: ProgressStatus;
  isBodyweightOnly: boolean;
  history: ExerciseHistoryPoint[];
}

export interface MuscleRegionProgress {
  id: MuscleRegionId;
  label: string;
  shortLabel: string;
  side: "front" | "back";
  currentSets: number;
  previousSets: number;
  currentVolume: number;
  previousVolume: number;
  strengthDeltaPct: number | null;
  volumeDeltaPct: number | null;
  strengthStatus: ProgressStatus;
  volumeStatus: ProgressStatus;
  matchedExercisesCount: number;
  exercises: ExerciseProgressItem[];
}

export interface WorkoutMuscleProgress {
  periodDays: number;
  displayUnit: WeightUnit;
  window: {
    currentFrom: string;
    currentTo: string;
    previousFrom: string;
    previousTo: string;
  };
  totals: {
    strength: Record<ProgressStatus, number>;
    volume: Record<ProgressStatus, number>;
  };
  hasAnyData: boolean;
  regions: MuscleRegionProgress[];
}

interface RawSetEntry {
  weight: number;
  reps: number;
  isBodyweight: boolean;
}

interface WindowBucket {
  sets: RawSetEntry[];
  best1RMKg: number;
  bestReps: number;
  totalVolumeKg: number;
  totalReps: number;
}

function createWindowBucket(): WindowBucket {
  return { sets: [], best1RMKg: 0, bestReps: 0, totalVolumeKg: 0, totalReps: 0 };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function statusFor(deltaPct: number | null, currentSets: number): ProgressStatus {
  if (deltaPct !== null) {
    if (deltaPct >= 0.5) return "up";
    if (deltaPct <= -0.5) return "down";
    return "flat";
  }
  return currentSets > 0 ? "baseline" : "idle";
}

function pickTopSet(sets: RawSetEntry[], displayUnit: WeightUnit): string | null {
  if (sets.length === 0) return null;
  const hasPositiveWeight = sets.some((s) => s.weight > 0);
  let best = sets[0];
  let bestScore = hasPositiveWeight ? calculate1RM(Math.max(0, best.weight), best.reps) : best.reps;

  for (let i = 1; i < sets.length; i++) {
    const s = sets[i];
    const score = hasPositiveWeight ? calculate1RM(Math.max(0, s.weight), s.reps) : s.reps;
    if (
      score > bestScore ||
      (score === bestScore &&
        (s.weight > best.weight || (s.weight === best.weight && s.reps > best.reps)))
    ) {
      best = s;
      bestScore = score;
    }
  }
  return formatSetSummary(best, displayUnit);
}

export async function getWorkoutMuscleProgress(
  userId: string,
  displayUnit: WeightUnit = "kg",
  timezone: string = "UTC",
  anchorDate?: string,
  days: number = 7,
): Promise<WorkoutMuscleProgress> {
  const periodDays = Math.max(1, Math.min(180, Math.floor(days)));
  const anchor = anchorDate ?? todayInTz(timezone);
  const currentFrom = shiftCalendarDate(anchor, -(periodDays - 1));
  const currentTo = anchor;
  const previousFrom = shiftCalendarDate(anchor, -(periodDays * 2 - 1));
  const previousTo = shiftCalendarDate(anchor, -periodDays);
  const historyDays = Math.max(periodDays * 2, 90);
  const historyFrom = shiftCalendarDate(anchor, -(historyDays - 1));

  const workouts = await db
    .selectFrom("workout")
    .selectAll()
    .where("user_id", "=", userId)
    .where("date", ">=", dayBoundsInTz(historyFrom, timezone).start.toISOString())
    .where("date", "<", dayBoundsInTz(anchor, timezone).end.toISOString())
    .orderBy("date", "asc")
    .execute();

  const workoutIds = workouts.map((w) => w.id);
  const wes =
    workoutIds.length > 0
      ? await db
          .selectFrom("workout_exercise as we")
          .innerJoin("exercise as e", "e.id", "we.exercise_id")
          .select([
            "we.id as we_id",
            "we.workout_id as workout_id",
            "we.exercise_id as exercise_id",
            "e.name as ex_name",
            "e.muscle_group as ex_muscle_group",
          ])
          .where("we.workout_id", "in", workoutIds)
          .execute()
      : [];

  const weIds = wes.map((w) => w.we_id);
  const sets =
    weIds.length > 0
      ? await db
          .selectFrom("workout_set")
          .selectAll()
          .where("workout_exercise_id", "in", weIds)
          .orderBy("set_number", "asc")
          .execute()
      : [];

  const setsByWe = new Map<string, typeof sets>();
  for (const s of sets) {
    const arr = setsByWe.get(s.workout_exercise_id);
    if (arr) arr.push(s);
    else setsByWe.set(s.workout_exercise_id, [s]);
  }

  const wesByWorkout = new Map<string, typeof wes>();
  for (const we of wes) {
    const arr = wesByWorkout.get(we.workout_id);
    if (arr) arr.push(we);
    else wesByWorkout.set(we.workout_id, [we]);
  }

  type ExerciseAccumulator = {
    exerciseId: string;
    name: string;
    region: MuscleRegionId | null;
    current: WindowBucket;
    previous: WindowBucket;
    historyByDate: Map<
      string,
      { topWeightKg: number; top1RMKg: number; volumeKg: number; bestReps: number; totalReps: number }
    >;
  };

  const byExercise = new Map<string, ExerciseAccumulator>();

  for (const w of workouts) {
    const workoutDate = localDateInTz(w.date, timezone);
    const inCurrent = workoutDate >= currentFrom && workoutDate <= currentTo;
    const inPrevious = workoutDate >= previousFrom && workoutDate <= previousTo;

    for (const we of wesByWorkout.get(w.id) ?? []) {
      const workingSets = (setsByWe.get(we.we_id) ?? []).filter((s) => !s.is_warmup);
      if (workingSets.length === 0) continue;

      let acc = byExercise.get(we.exercise_id);
      if (!acc) {
        acc = {
          exerciseId: we.exercise_id,
          name: we.ex_name,
          region: lookupMuscleRegion(we.ex_name, we.ex_muscle_group),
          current: createWindowBucket(),
          previous: createWindowBucket(),
          historyByDate: new Map(),
        };
        byExercise.set(we.exercise_id, acc);
      }

      let dayEntry = acc.historyByDate.get(workoutDate);
      if (!dayEntry) {
        dayEntry = { topWeightKg: 0, top1RMKg: 0, volumeKg: 0, bestReps: 0, totalReps: 0 };
        acc.historyByDate.set(workoutDate, dayEntry);
      }

      const targetBucket = inCurrent ? acc.current : inPrevious ? acc.previous : null;

      for (const s of workingSets) {
        const effectiveWeightKg = Math.max(0, s.weight);
        const est1RMKg = calculate1RM(effectiveWeightKg, s.reps);
        const volKg = effectiveWeightKg * s.reps;

        if (effectiveWeightKg > dayEntry.topWeightKg) dayEntry.topWeightKg = effectiveWeightKg;
        if (est1RMKg > dayEntry.top1RMKg) dayEntry.top1RMKg = est1RMKg;
        dayEntry.volumeKg += volKg;
        dayEntry.totalReps += s.reps;
        if (s.reps > dayEntry.bestReps) dayEntry.bestReps = s.reps;

        if (targetBucket) {
          targetBucket.sets.push({
            weight: s.weight,
            reps: s.reps,
            isBodyweight: Boolean(s.is_bodyweight),
          });
          if (est1RMKg > targetBucket.best1RMKg) targetBucket.best1RMKg = est1RMKg;
          if (s.reps > targetBucket.bestReps) targetBucket.bestReps = s.reps;
          targetBucket.totalVolumeKg += volKg;
          targetBucket.totalReps += s.reps;
        }
      }
    }
  }

  const exercisesByRegion = new Map<
    MuscleRegionId,
    Array<{
      item: ExerciseProgressItem;
      curVolumeKg: number;
      prevVolumeKg: number;
      curReps: number;
      prevReps: number;
    }>
  >();
  for (const id of MUSCLE_REGIONS) {
    exercisesByRegion.set(id, []);
  }

  for (const acc of byExercise.values()) {
    if (!acc.region) continue;
    const currentSets = acc.current.sets.length;
    const previousSets = acc.previous.sets.length;
    if (currentSets === 0 && previousSets === 0) continue;

    const allWindowSets = [...acc.current.sets, ...acc.previous.sets];
    const isBodyweightOnly = allWindowSets.every((s) => Math.max(0, s.weight) === 0);

    let strengthDeltaPct: number | null = null;
    let volumeDeltaPct: number | null = null;

    if (isBodyweightOnly) {
      if (acc.current.bestReps > 0 && acc.previous.bestReps > 0) {
        strengthDeltaPct = round1(((acc.current.bestReps - acc.previous.bestReps) / acc.previous.bestReps) * 100);
      }
      if (acc.current.totalReps > 0 && acc.previous.totalReps > 0) {
        volumeDeltaPct = round1(((acc.current.totalReps - acc.previous.totalReps) / acc.previous.totalReps) * 100);
      }
    } else {
      if (acc.current.best1RMKg > 0 && acc.previous.best1RMKg > 0) {
        strengthDeltaPct = round1(((acc.current.best1RMKg - acc.previous.best1RMKg) / acc.previous.best1RMKg) * 100);
      }
      if (acc.current.totalVolumeKg > 0 && acc.previous.totalVolumeKg > 0) {
        volumeDeltaPct = round1(((acc.current.totalVolumeKg - acc.previous.totalVolumeKg) / acc.previous.totalVolumeKg) * 100);
      }
    }

    const history: ExerciseHistoryPoint[] = Array.from(acc.historyByDate.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-20)
      .map(([date, h]) => ({
        date,
        topWeight: fromKg(h.topWeightKg, displayUnit),
        top1RM: fromKg(h.top1RMKg, displayUnit),
        volume: fromKg(h.volumeKg, displayUnit),
        bestReps: h.bestReps,
        totalReps: h.totalReps,
      }));

    const item: ExerciseProgressItem = {
      exerciseId: acc.exerciseId,
      name: acc.name,
      currentSets,
      previousSets,
      currentTopSet: pickTopSet(acc.current.sets, displayUnit),
      previousTopSet: pickTopSet(acc.previous.sets, displayUnit),
      current1RM: acc.current.best1RMKg > 0 ? fromKg(acc.current.best1RMKg, displayUnit) : null,
      previous1RM: acc.previous.best1RMKg > 0 ? fromKg(acc.previous.best1RMKg, displayUnit) : null,
      currentVolume: fromKg(acc.current.totalVolumeKg, displayUnit),
      previousVolume: fromKg(acc.previous.totalVolumeKg, displayUnit),
      strengthDeltaPct,
      volumeDeltaPct,
      strengthStatus: statusFor(strengthDeltaPct, currentSets),
      volumeStatus: statusFor(volumeDeltaPct, currentSets),
      isBodyweightOnly,
      history,
    };

    exercisesByRegion.get(acc.region)!.push({
      item,
      curVolumeKg: acc.current.totalVolumeKg,
      prevVolumeKg: acc.previous.totalVolumeKg,
      curReps: acc.current.totalReps,
      prevReps: acc.previous.totalReps,
    });
  }

  const emptyCounts = (): Record<ProgressStatus, number> => ({
    up: 0,
    flat: 0,
    down: 0,
    baseline: 0,
    idle: 0,
  });
  const strengthTotals = emptyCounts();
  const volumeTotals = emptyCounts();

  const regions: MuscleRegionProgress[] = MUSCLE_REGIONS.map((id) => {
    const meta = MUSCLE_REGION_META[id];
    const entries = exercisesByRegion.get(id)!;
    entries.sort(
      (a, b) =>
        b.item.currentSets - a.item.currentSets ||
        b.item.previousSets - a.item.previousSets ||
        a.item.name.localeCompare(b.item.name),
    );

    const exercisesList = entries.map((e) => e.item);
    const currentSets = exercisesList.reduce((sum, e) => sum + e.currentSets, 0);
    const previousSets = exercisesList.reduce((sum, e) => sum + e.previousSets, 0);
    const curVolKg = entries.reduce((sum, e) => sum + e.curVolumeKg, 0);
    const prevVolKg = entries.reduce((sum, e) => sum + e.prevVolumeKg, 0);
    const curReps = entries.reduce((sum, e) => sum + e.curReps, 0);
    const prevReps = entries.reduce((sum, e) => sum + e.prevReps, 0);

    const matchedStrength = exercisesList
      .map((e) => e.strengthDeltaPct)
      .filter((d): d is number => d !== null);

    const strengthDeltaPct =
      matchedStrength.length > 0
        ? round1(matchedStrength.reduce((sum, d) => sum + d, 0) / matchedStrength.length)
        : null;

    let volumeDeltaPct: number | null = null;
    if (curVolKg > 0 && prevVolKg > 0) {
      volumeDeltaPct = round1(((curVolKg - prevVolKg) / prevVolKg) * 100);
    } else if (
      exercisesList.length > 0 &&
      exercisesList.every((e) => e.isBodyweightOnly) &&
      curReps > 0 &&
      prevReps > 0
    ) {
      volumeDeltaPct = round1(((curReps - prevReps) / prevReps) * 100);
    }

    const strengthStatus = statusFor(strengthDeltaPct, currentSets);
    const volumeStatus = statusFor(volumeDeltaPct, currentSets);
    strengthTotals[strengthStatus] += 1;
    volumeTotals[volumeStatus] += 1;

    return {
      id,
      label: meta.label,
      shortLabel: meta.shortLabel,
      side: meta.side,
      currentSets,
      previousSets,
      currentVolume: fromKg(curVolKg, displayUnit),
      previousVolume: fromKg(prevVolKg, displayUnit),
      strengthDeltaPct,
      volumeDeltaPct,
      strengthStatus,
      volumeStatus,
      matchedExercisesCount: matchedStrength.length,
      exercises: exercisesList,
    };
  });

  const hasAnyData = regions.some((r) => r.currentSets > 0 || r.previousSets > 0);

  return {
    periodDays,
    displayUnit,
    window: { currentFrom, currentTo, previousFrom, previousTo },
    totals: { strength: strengthTotals, volume: volumeTotals },
    hasAnyData,
    regions,
  };
}
