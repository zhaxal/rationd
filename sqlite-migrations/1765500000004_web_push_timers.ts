/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("push_subscription")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("endpoint", "text", (col) => col.notNull())
    .addColumn("p256dh", "text", (col) => col.notNull())
    .addColumn("auth", "text", (col) => col.notNull())
    .addColumn("user_agent", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("push_subscription_user_endpoint_uidx")
    .on("push_subscription")
    .columns(["user_id", "endpoint"])
    .unique()
    .execute();

  await db.schema
    .createIndex("push_subscription_user_idx")
    .on("push_subscription")
    .columns(["user_id"])
    .execute();

  await db.schema
    .createTable("rest_timer_schedule")
    .addColumn("user_id", "text", (col) =>
      col.primaryKey().notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("timer_id", "text", (col) => col.notNull())
    .addColumn("fire_at", "text", (col) => col.notNull())
    .addColumn("total_seconds", "integer", (col) => col.notNull())
    .addColumn("status", "text", (col) => col.notNull().defaultTo("scheduled"))
    .addColumn("external_job_id", "text")
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("rest_timer_schedule_status_fire_idx")
    .on("rest_timer_schedule")
    .columns(["status", "fire_at"])
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("rest_timer_schedule").ifExists().execute();
  await db.schema.dropTable("push_subscription").ifExists().execute();
}
