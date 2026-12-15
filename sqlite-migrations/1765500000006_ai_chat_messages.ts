/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("ai_chat_message")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("role", "text", (col) => col.notNull())
    .addColumn("parts_json", "text", (col) => col.notNull())
    .addColumn("run_id", "text")
    .addColumn("seq", "integer", (col) => col.notNull())
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("ai_chat_message_user_seq_idx")
    .on("ai_chat_message")
    .columns(["user_id", "seq"])
    .execute();

  await db.schema
    .createIndex("ai_chat_message_user_run_idx")
    .on("ai_chat_message")
    .columns(["user_id", "run_id"])
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("ai_chat_message").ifExists().execute();
}
