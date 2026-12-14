import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { SqliteDialect } from "kysely";
import { defineConfig } from "kysely-ctl";

function resolveDbPath() {
  const raw = process.env.DATABASE_URL || "file:./dev.db";
  if (raw === ":memory:" || raw === "file::memory:") {
    return ":memory:";
  }
  const stripped = raw.startsWith("file:") ? raw.slice(5) : raw;
  const withoutQuery = stripped.split("?")[0] || "./dev.db";
  return path.resolve(withoutQuery);
}

export default defineConfig({
  dialect: new SqliteDialect({
    database: async () => {
      const dbPath = resolveDbPath();
      if (dbPath !== ":memory:") {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      }
      const instance = new Database(dbPath);
      instance.pragma("journal_mode = WAL");
      instance.pragma("foreign_keys = ON");
      instance.pragma("busy_timeout = 5000");
      return instance;
    },
  }),
  migrations: {
    migrationFolder: "sqlite-migrations",
  },
});
