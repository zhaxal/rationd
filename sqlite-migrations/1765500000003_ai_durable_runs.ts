/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("ai_attachment")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("media_type", "text", (col) => col.notNull())
    .addColumn("filename", "text")
    .addColumn("byte_size", "integer", (col) => col.notNull())
    .addColumn("data_base64", "text", (col) => col.notNull())
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("expires_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("ai_attachment_user_created_idx")
    .on("ai_attachment")
    .columns(["user_id", "created_at"])
    .execute();

  await db.schema
    .createIndex("ai_attachment_expires_idx")
    .on("ai_attachment")
    .columns(["expires_at"])
    .execute();

  await db.schema
    .createTable("ai_chat_run")
    .addColumn("id", "text", (col) => col.primaryKey().notNull())
    .addColumn("user_id", "text", (col) =>
      col.notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("status", "text", (col) => col.notNull().defaultTo("running"))
    .addColumn("current_date", "text")
    .addColumn("request_messages_json", "text", (col) => col.notNull())
    .addColumn("response_message_json", "text")
    .addColumn("mutated_scopes_json", "text", (col) => col.notNull().defaultTo("[]"))
    .addColumn("error_message", "text")
    .addColumn("created_at", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("ai_chat_run_user_updated_idx")
    .on("ai_chat_run")
    .columns(["user_id", "updated_at"])
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("ai_chat_run").ifExists().execute();
  await db.schema.dropTable("ai_attachment").ifExists().execute();
}
