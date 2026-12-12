import Database from "better-sqlite3";
import { SqliteDialect } from "kysely";
import { defineConfig } from "kysely-ctl";

function resolveDbPath() {
  const raw = process.env.DATABASE_URL || "file:./dev.db";
  return raw.startsWith("file:") ? raw.slice(5) : raw;
}

export default defineConfig({
  dialect: new SqliteDialect({
    database: new Database(resolveDbPath()),
  }),
  migrations: {
    migrationFolder: "sqlite-migrations",
  },
});
