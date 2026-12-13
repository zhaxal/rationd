/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("ai_settings")
    .addColumn("user_id", "text", (col) =>
      col.primaryKey().notNull().references("user.id").onDelete("cascade"),
    )
    .addColumn("provider", "text", (col) => col.notNull().defaultTo("gemini"))
    .addColumn("model", "text", (col) => col.notNull().defaultTo("gemini-2.5-flash"))
    .addColumn("base_url", "text")
    .addColumn("api_key_enc", "text", (col) => col.notNull())
    .addColumn("key_hint", "text", (col) => col.notNull())
    .addColumn("updated_at", "text", (col) => col.notNull())
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("ai_settings").ifExists().execute();
}
