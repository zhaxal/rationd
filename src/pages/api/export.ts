import type { NextApiRequest, NextApiResponse } from "next";
import { db } from "@/database";
import { lookupMuscleGroup } from "@/lib/default-exercises";
import { getAuthUser } from "@/lib/get-user";
import { serializeProduct } from "@/lib/products";
import { localDateInTz } from "@/lib/time";
import { BODY_WEIGHT_DECIMALS, fromKg, isWeightUnit, type WeightUnit } from "@/lib/units";
import { loadSerializedWorkoutsBatch } from "@/lib/workout-stats";
import { serializeFoodEntry } from "./entries/index";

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
    const format = req.query.format === "csv" ? "csv" : "json";
    const stamp = new Date().toISOString().slice(0, 10);
    const displayUnit: WeightUnit = isWeightUnit(user.weight_unit) ? user.weight_unit : "kg";

    if (format === "csv") {
      const entries = await db
        .selectFrom("food_entry")
        .selectAll()
        .where("user_id", "=", user.id)
        .orderBy("consumed_at", "asc")
        .execute();

      const csvRow = (values: unknown[]) =>
        values
          .map((v) => {
            let s = String(v ?? "");
            if (/^[\t\r ]*[=+\-@]/.test(s)) {
              s = `'${s}`;
            }
            return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
          })
          .join(",");

      const header = [
        "consumedAt",
        "mealType",
        "name",
        "calories",
        "protein_g",
        "carbs_g",
        "fat_g",
        "fiber_g",
        "sugar_g",
        "sodium_mg",
        "quantity",
        "quantityUnit",
        "productId",
        "source",
      ];
      const rows = entries.map((e) =>
        csvRow([
          e.consumed_at,
          e.meal_type,
          e.name,
          e.calories,
          e.protein,
          e.carbs,
          e.fat,
          e.fiber,
          e.sugar,
          e.sodium,
          e.quantity,
          e.quantity_unit,
          e.product_id,
          e.source,
        ]),
      );

      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="diet-entries-${stamp}.csv"`);
      res.status(200).send([csvRow(header), ...rows].join("\n"));
      return;
    }

    const [entries, weightLogs, favorites, templates, products, workoutRows, exercises] =
      await Promise.all([
        db.selectFrom("food_entry").selectAll().where("user_id", "=", user.id).orderBy("consumed_at", "asc").execute(),
        db.selectFrom("weight_log").selectAll().where("user_id", "=", user.id).orderBy("logged_at", "asc").execute(),
        db.selectFrom("favorite").selectAll().where("user_id", "=", user.id).orderBy("created_at", "asc").execute(),
        db.selectFrom("meal_template").selectAll().where("user_id", "=", user.id).orderBy("created_at", "asc").execute(),
        db.selectFrom("product").selectAll().where("user_id", "=", user.id).orderBy("created_at", "asc").execute(),
        db.selectFrom("workout").select("id").where("user_id", "=", user.id).orderBy("date", "asc").execute(),
        db.selectFrom("exercise").selectAll().where("user_id", "=", user.id).orderBy("name", "asc").execute(),
      ]);

    const workouts = await loadSerializedWorkoutsBatch(
      db,
      workoutRows.map((r) => r.id),
    );

  const payload = {
    exportedAt: new Date().toISOString(),
    units: {
      energy: "kcal",
      nutrients: "g, except sodium in mg",
      weight: "kg (canonical); `weight` is also given in the account's unit",
      products: "per 100 g or 100 ml, per each product's `basis`",
    },
    profile: {
      email: user.email,
      dailyCalories: user.daily_calories,
      dailyProtein: user.daily_protein,
      dailyCarbs: user.daily_carbs,
      dailyFat: user.daily_fat,
      dailyFiber: user.daily_fiber,
      dailySugar: user.daily_sugar,
      dailySodium: user.daily_sodium,
      weightUnit: user.weight_unit,
      timezone: user.timezone,
      sex: user.sex,
      birthYear: user.birth_year,
      heightCm: user.height_cm,
    },
    entries: entries.map(serializeFoodEntry),
    weightLogs: weightLogs.map((l) => ({
      id: l.id,
      userId: l.user_id,
      weightKg: l.weight,
      weight: fromKg(l.weight, displayUnit, BODY_WEIGHT_DECIMALS),
      enteredUnit: l.unit,
      displayUnit,
      loggedAt: l.logged_at,
      createdAt: l.created_at,
    })),
    favorites: favorites.map((f) => ({
      id: f.id,
      userId: f.user_id,
      name: f.name,
      calories: f.calories,
      protein: f.protein,
      carbs: f.carbs,
      fat: f.fat,
      fiber: f.fiber,
      sugar: f.sugar,
      sodium: f.sodium,
      mealType: f.meal_type,
      createdAt: f.created_at,
    })),
    products: products.map(serializeProduct),
    workouts: workouts.map((w) => ({
      id: w.id,
      date: localDateInTz(w.date, user.timezone),
      title: w.title,
      rawNote: w.rawNote,
      exercises: w.exercises.map((we) => ({
        name: we.exercise.name,
        muscleGroup: we.exercise.muscleGroup ?? lookupMuscleGroup(we.exercise.name) ?? null,
        sets: we.sets.map((s) => ({
          setNumber: s.setNumber,
          weight: fromKg(s.weight, displayUnit),
          weightKg: s.weight,
          unit: displayUnit,
          reps: s.reps,
          isWarmup: s.isWarmup,
          isBodyweight: s.isBodyweight,
        })),
      })),
    })),
    exercises: exercises.map((ex) => ({
      id: ex.id,
      name: ex.name,
      normalized: ex.normalized,
      muscleGroup: ex.muscle_group ?? lookupMuscleGroup(ex.name) ?? null,
    })),
    templates: templates.map((t) => {
      const base = { id: t.id, userId: t.user_id, name: t.name, createdAt: t.created_at };
      try {
        return { ...base, items: JSON.parse(t.items) };
      } catch {
        return { ...base, items: [], itemsUnparsed: t.items };
      }
    }),
  };

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="diet-export-${stamp}.json"`);
  res.status(200).send(JSON.stringify(payload, null, 2));
  } catch (err) {
    console.error("Error in export GET handler:", err);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
