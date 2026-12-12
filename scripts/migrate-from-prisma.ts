import fs from "node:fs";
import path from "node:path";
import { promises as fsp } from "node:fs";
import Database from "better-sqlite3";
import { FileMigrationProvider, Kysely, Migrator, SqliteDialect } from "kysely";
import type { DB } from "../src/types/db";

function toIso(val: unknown): string {
  if (typeof val === "number" && Number.isFinite(val)) {
    return new Date(val).toISOString();
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      return new Date(Number(trimmed)).toISOString();
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

function stripFilePrefix(raw: string): string {
  return raw.startsWith("file:") ? raw.slice(5) : raw;
}

export interface MigrationReport {
  users: number;
  products: number;
  mealTemplates: number;
  weightLogs: number;
  favorites: number;
  foodEntries: number;
  workouts: number;
  exercises: number;
  workoutExercises: number;
  workoutSets: number;
}

export async function migrateFromPrisma(
  sourceDbPath: string,
  targetDbPath: string,
): Promise<MigrationReport> {
  const srcPath = path.resolve(stripFilePrefix(sourceDbPath));
  const dstPath = path.resolve(stripFilePrefix(targetDbPath));

  if (!fs.existsSync(srcPath)) {
    throw new Error(`Source Prisma database not found: ${srcPath}`);
  }
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });

  const targetSqlite = new Database(dstPath);
  targetSqlite.pragma("journal_mode = WAL");
  targetSqlite.pragma("foreign_keys = ON");

  const targetDb = new Kysely<DB>({
    dialect: new SqliteDialect({ database: targetSqlite }),
  });

  const migrator = new Migrator({
    db: targetDb,
    provider: new FileMigrationProvider({
      fs: fsp,
      path,
      migrationFolder: path.resolve(process.cwd(), "sqlite-migrations"),
    }),
  });
  const { error } = await migrator.migrateToLatest();
  if (error) {
    targetSqlite.close();
    throw error;
  }

  const sourceSqlite = new Database(srcPath, { readonly: true });

  try {
    const tableExists = (name: string) =>
      Boolean(
        sourceSqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(name),
      );

    const readAll = <T>(name: string): T[] => {
      if (!tableExists(name)) return [];
      return sourceSqlite.prepare(`SELECT * FROM "${name}"`).all() as T[];
    };

    const users = readAll<Record<string, unknown>>("User");
    const products = readAll<Record<string, unknown>>("Product");
    const templates = readAll<Record<string, unknown>>("MealTemplate");
    const weights = readAll<Record<string, unknown>>("WeightLog");
    const favorites = readAll<Record<string, unknown>>("Favorite");
    const entries = readAll<Record<string, unknown>>("FoodEntry");
    const workouts = readAll<Record<string, unknown>>("Workout");
    const exercises = readAll<Record<string, unknown>>("Exercise");
    const workoutExercises = readAll<Record<string, unknown>>("WorkoutExercise");
    const workoutSets = readAll<Record<string, unknown>>("WorkoutSet");

    const run = targetSqlite.transaction(() => {
      const insertUser = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "user" (
          "id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt",
          "api_key", "daily_calories", "daily_protein", "daily_carbs", "daily_fat",
          "daily_fiber", "daily_sugar", "daily_sodium", "weight_unit", "timezone",
          "sex", "birth_year", "height_cm"
        ) VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertAccount = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "account" (
          "id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt"
        ) VALUES (?, ?, 'credential', ?, ?, ?, ?)
      `);

      for (const u of users) {
        const email = String(u.email).trim().toLowerCase();
        const createdAt = toIso(u.createdAt);
        const name = email.split("@")[0] || "user";
        insertUser.run(
          u.id,
          name,
          email,
          createdAt,
          createdAt,
          u.apiKey,
          u.dailyCalories ?? null,
          u.dailyProtein ?? null,
          u.dailyCarbs ?? null,
          u.dailyFat ?? null,
          u.dailyFiber ?? null,
          u.dailySugar ?? null,
          u.dailySodium ?? null,
          u.weightUnit ?? "kg",
          u.timezone ?? "UTC",
          u.sex ?? null,
          u.birthYear ?? null,
          u.heightCm ?? null,
        );
        insertAccount.run(
          `acc_${String(u.id)}`,
          u.id,
          u.id,
          u.passwordHash,
          createdAt,
          createdAt,
        );
      }

      const insertProduct = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "product" (
          "id", "user_id", "name", "brand", "barcode", "basis", "calories",
          "protein", "carbs", "fat", "fiber", "sugar", "sodium",
          "serving_size", "serving_unit", "source", "created_at", "updated_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const p of products) {
        insertProduct.run(
          p.id,
          p.userId,
          p.name,
          p.brand ?? null,
          p.barcode ?? null,
          p.basis ?? "100g",
          p.calories,
          p.protein ?? 0,
          p.carbs ?? 0,
          p.fat ?? 0,
          p.fiber ?? 0,
          p.sugar ?? 0,
          p.sodium ?? 0,
          p.servingSize ?? null,
          p.servingUnit ?? null,
          p.source ?? "manual",
          toIso(p.createdAt),
          toIso(p.updatedAt),
        );
      }

      const insertTemplate = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "meal_template" ("id", "user_id", "name", "items", "created_at")
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const t of templates) {
        insertTemplate.run(t.id, t.userId, t.name, t.items, toIso(t.createdAt));
      }

      const insertWeight = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "weight_log" ("id", "user_id", "weight", "unit", "logged_at", "created_at")
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const w of weights) {
        insertWeight.run(
          w.id,
          w.userId,
          w.weight,
          w.unit ?? "kg",
          toIso(w.loggedAt),
          toIso(w.createdAt),
        );
      }

      const insertFavorite = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "favorite" (
          "id", "user_id", "name", "calories", "protein", "carbs", "fat",
          "fiber", "sugar", "sodium", "meal_type", "created_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const f of favorites) {
        insertFavorite.run(
          f.id,
          f.userId,
          f.name,
          f.calories,
          f.protein ?? 0,
          f.carbs ?? 0,
          f.fat ?? 0,
          f.fiber ?? 0,
          f.sugar ?? 0,
          f.sodium ?? 0,
          f.mealType ?? null,
          toIso(f.createdAt),
        );
      }

      const insertEntry = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "food_entry" (
          "id", "user_id", "name", "calories", "protein", "carbs", "fat",
          "fiber", "sugar", "sodium", "meal_type", "product_id",
          "quantity", "quantity_unit", "source", "consumed_at", "created_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const e of entries) {
        insertEntry.run(
          e.id,
          e.userId,
          e.name,
          e.calories,
          e.protein ?? 0,
          e.carbs ?? 0,
          e.fat ?? 0,
          e.fiber ?? 0,
          e.sugar ?? 0,
          e.sodium ?? 0,
          e.mealType,
          e.productId ?? null,
          e.quantity ?? null,
          e.quantityUnit ?? null,
          e.source ?? "ui",
          toIso(e.consumedAt),
          toIso(e.createdAt),
        );
      }

      const insertWorkout = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "workout" (
          "id", "user_id", "date", "title", "raw_note", "notes", "source", "created_at", "updated_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const w of workouts) {
        insertWorkout.run(
          w.id,
          w.userId,
          toIso(w.date),
          w.title ?? "Workout",
          w.rawNote,
          w.notes ?? null,
          w.source ?? "ui",
          toIso(w.createdAt),
          toIso(w.updatedAt),
        );
      }

      const insertExercise = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "exercise" (
          "id", "user_id", "name", "normalized", "muscle_group", "created_at", "updated_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const ex of exercises) {
        insertExercise.run(
          ex.id,
          ex.userId,
          ex.name,
          ex.normalized,
          ex.muscleGroup ?? null,
          toIso(ex.createdAt),
          toIso(ex.updatedAt),
        );
      }

      const insertWorkoutEx = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "workout_exercise" (
          "id", "workout_id", "exercise_id", "sort_order", "notes"
        ) VALUES (?, ?, ?, ?, ?)
      `);
      for (const we of workoutExercises) {
        insertWorkoutEx.run(
          we.id,
          we.workoutId,
          we.exerciseId,
          we.order ?? 0,
          we.notes ?? null,
        );
      }

      const insertSet = targetSqlite.prepare(`
        INSERT OR IGNORE INTO "workout_set" (
          "id", "workout_exercise_id", "set_number", "weight", "unit", "reps",
          "is_warmup", "is_bodyweight", "rpe", "notes", "created_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of workoutSets) {
        insertSet.run(
          s.id,
          s.workoutExerciseId,
          s.setNumber,
          s.weight,
          s.unit ?? "kg",
          s.reps,
          s.isWarmup ? 1 : 0,
          s.isBodyweight ? 1 : 0,
          s.rpe ?? null,
          s.notes ?? null,
          toIso(s.createdAt),
        );
      }
    });

    run();

    return {
      users: users.length,
      products: products.length,
      mealTemplates: templates.length,
      weightLogs: weights.length,
      favorites: favorites.length,
      foodEntries: entries.length,
      workouts: workouts.length,
      exercises: exercises.length,
      workoutExercises: workoutExercises.length,
      workoutSets: workoutSets.length,
    };
  } finally {
    sourceSqlite.close();
    targetSqlite.close();
  }
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isCli) {
  const src = process.argv[2];
  const dst = process.argv[3] || process.env.DATABASE_URL || "./dev.db";
  if (!src) {
    console.error("Usage: npx tsx scripts/migrate-from-prisma.ts <old-prisma-diet.db> [target-db]");
    process.exit(1);
  }
  migrateFromPrisma(src, dst)
    .then((report) => {
      console.log("Migration complete:", report);
    })
    .catch((err) => {
      console.error("Migration failed:", err);
      process.exit(1);
    });
}
