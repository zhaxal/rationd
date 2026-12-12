/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("product")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade")
    )
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("brand", "text")
    .addColumn("barcode", "text")
    .addColumn("basis", "text", (col) => col.notNull().defaultTo("100g"))
    .addColumn("calories", "real", (col) => col.notNull())
    .addColumn("protein", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("carbs", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("fat", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("fiber", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("sugar", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("sodium", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("serving_size", "real")
    .addColumn("serving_unit", "text")
    .addColumn("source", "text", (col) => col.notNull().defaultTo("manual"))
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("product_user_barcode_uidx")
    .on("product")
    .columns(["user_id", "barcode"])
    .unique()
    .execute();

  await db.schema
    .createIndex("product_user_name_idx")
    .on("product")
    .columns(["user_id", "name"])
    .execute();

  await db.schema
    .createTable("meal_template")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade")
    )
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("items", "text", (col) => col.notNull())
    .addColumn("created_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("meal_template_user_idx")
    .on("meal_template")
    .column("user_id")
    .execute();

  await db.schema
    .createTable("weight_log")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade")
    )
    .addColumn("weight", "real", (col) => col.notNull())
    .addColumn("unit", "text", (col) => col.notNull().defaultTo("kg"))
    .addColumn("logged_at", "text", (col) => col.notNull())
    .addColumn("created_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("weight_log_user_logged_idx")
    .on("weight_log")
    .columns(["user_id", "logged_at"])
    .execute();

  await db.schema
    .createTable("favorite")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade")
    )
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("calories", "integer", (col) => col.notNull())
    .addColumn("protein", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("carbs", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("fat", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("fiber", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("sugar", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("sodium", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("meal_type", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("favorite_user_idx")
    .on("favorite")
    .column("user_id")
    .execute();

  await db.schema
    .createTable("food_entry")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade")
    )
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("calories", "integer", (col) => col.notNull())
    .addColumn("protein", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("carbs", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("fat", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("fiber", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("sugar", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("sodium", "real", (col) => col.notNull().defaultTo(0))
    .addColumn("meal_type", "text", (col) => col.notNull())
    .addColumn("product_id", "text")
    .addColumn("quantity", "real")
    .addColumn("quantity_unit", "text")
    .addColumn("source", "text", (col) => col.notNull().defaultTo("ui"))
    .addColumn("consumed_at", "text", (col) => col.notNull())
    .addColumn("created_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("food_entry_user_consumed_idx")
    .on("food_entry")
    .columns(["user_id", "consumed_at"])
    .execute();

  await db.schema
    .createTable("workout")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade")
    )
    .addColumn("date", "text", (col) => col.notNull())
    .addColumn("title", "text", (col) => col.notNull().defaultTo("Workout"))
    .addColumn("raw_note", "text", (col) => col.notNull())
    .addColumn("notes", "text")
    .addColumn("source", "text", (col) => col.notNull().defaultTo("ui"))
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("workout_user_date_idx")
    .on("workout")
    .columns(["user_id", "date"])
    .execute();

  await db.schema
    .createTable("exercise")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade")
    )
    .addColumn("name", "text", (col) => col.notNull())
    .addColumn("normalized", "text", (col) => col.notNull())
    .addColumn("muscle_group", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("exercise_user_normalized_uidx")
    .on("exercise")
    .columns(["user_id", "normalized"])
    .unique()
    .execute();

  await db.schema
    .createIndex("exercise_user_name_idx")
    .on("exercise")
    .columns(["user_id", "name"])
    .execute();

  await db.schema
    .createTable("workout_exercise")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("workout_id", "text", (col) =>
      col.notNull().references("workout.id").onDelete("cascade")
    )
    .addColumn("exercise_id", "text", (col) =>
      col.notNull().references("exercise.id").onDelete("cascade")
    )
    .addColumn("sort_order", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("notes", "text")
    .execute();

  await db.schema
    .createIndex("workout_exercise_workout_idx")
    .on("workout_exercise")
    .column("workout_id")
    .execute();

  await db.schema
    .createIndex("workout_exercise_exercise_idx")
    .on("workout_exercise")
    .column("exercise_id")
    .execute();

  await db.schema
    .createTable("workout_set")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("workout_exercise_id", "text", (col) =>
      col.notNull().references("workout_exercise.id").onDelete("cascade")
    )
    .addColumn("set_number", "integer", (col) => col.notNull())
    .addColumn("weight", "real", (col) => col.notNull())
    .addColumn("unit", "text", (col) => col.notNull().defaultTo("kg"))
    .addColumn("reps", "integer", (col) => col.notNull())
    .addColumn("is_warmup", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("is_bodyweight", "integer", (col) => col.notNull().defaultTo(0))
    .addColumn("rpe", "real")
    .addColumn("notes", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("workout_set_workout_exercise_idx")
    .on("workout_set")
    .column("workout_exercise_id")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("workout_set").ifExists().execute();
  await db.schema.dropTable("workout_exercise").ifExists().execute();
  await db.schema.dropTable("exercise").ifExists().execute();
  await db.schema.dropTable("workout").ifExists().execute();
  await db.schema.dropTable("food_entry").ifExists().execute();
  await db.schema.dropTable("favorite").ifExists().execute();
  await db.schema.dropTable("weight_log").ifExists().execute();
  await db.schema.dropTable("meal_template").ifExists().execute();
  await db.schema.dropTable("product").ifExists().execute();
}
