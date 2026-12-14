import fs from "node:fs";
import path from "node:path";
import { createDatabaseConnector } from "@aws-amplifygen3/db-js";
import type BetterSqlite3 from "better-sqlite3";
import { Kysely, PostgresDialect, sql, SqliteDialect, type Dialect } from "kysely";
import { Pool } from "pg";
import type { DB } from "@/types/db";

const usePostgres = Boolean(
  process.env.AMPLIFY_BACKEND_BRANCH_ARN ||
    process.env.AMPLIFY_DATABASE_HOST ||
    process.env.AMPLIFY_BACKEND_URL ||
    process.env.DATABASE_URL?.startsWith("postgres"),
);

export const dbType: "postgres" | "sqlite" = usePostgres ? "postgres" : "sqlite";
export const likeOperator: "ilike" | "like" = usePostgres ? "ilike" : "like";

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function likeContains(column: string, query: string) {
  const pattern = `%${escapeLike(query)}%`;
  return usePostgres
    ? sql<boolean>`${sql.ref(column)} ilike ${pattern} escape '\\'`
    : sql<boolean>`${sql.ref(column)} like ${pattern} escape '\\'`;
}

export function isUniqueConstraintError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string") {
      if (code === "23505" || code.startsWith("SQLITE_CONSTRAINT")) {
        return true;
      }
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function attachPoolErrorHandler(pool: Pool): Pool {
  pool.on("error", (err) => {
    console.error("[db] idle Postgres pool error:", err);
  });
  return pool;
}

export function resolveSqlitePath(rawUrl = process.env.DATABASE_URL || "file:./dev.db"): string {
  if (rawUrl === ":memory:" || rawUrl === "file::memory:") {
    return ":memory:";
  }
  const stripped = rawUrl.startsWith("file:") ? rawUrl.slice(5) : rawUrl;
  const withoutQuery = stripped.split("?")[0] || "./dev.db";
  return path.resolve(/*turbopackIgnore: true*/ withoutQuery);
}

let dialect: Dialect;

if (usePostgres) {
  dialect = new PostgresDialect({
    pool: async () => {
      if (
        process.env.AMPLIFY_BACKEND_BRANCH_ARN ||
        process.env.AMPLIFY_DATABASE_HOST ||
        process.env.AMPLIFY_BACKEND_URL
      ) {
        const connector = createDatabaseConnector();
        const cfg = await connector.pgConfig();
        return attachPoolErrorHandler(
          new Pool({
            ...cfg,
            max: 3,
            idleTimeoutMillis: 20_000,
            connectionTimeoutMillis: 15_000,
          }),
        );
      }
      return attachPoolErrorHandler(
        new Pool({
          connectionString: process.env.DATABASE_URL,
          max: 5,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 15_000,
        }),
      );
    },
  });
} else {
  dialect = new SqliteDialect({
    database: async () => {
      const mod = await import(/* turbopackIgnore: true */ "better-sqlite3");
      const Database = mod.default as typeof BetterSqlite3;
      const dbPath = resolveSqlitePath();
      if (dbPath !== ":memory:") {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      }
      const instance = new Database(dbPath);
      instance.pragma("journal_mode = WAL");
      instance.pragma("foreign_keys = ON");
      instance.pragma("busy_timeout = 5000");
      return instance;
    },
  });
}

export { dialect };

export const db = new Kysely<DB>({
  dialect,
});
