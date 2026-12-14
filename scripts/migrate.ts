import fsSync from "node:fs";
import path from "node:path";
import { promises as fs } from "node:fs";
import { FileMigrationProvider, Kysely, Migrator, SqliteDialect } from "kysely";

const isPostgresConfigured = Boolean(
  process.env.AMPLIFY_BACKEND_BRANCH_ARN ||
    process.env.AMPLIFY_DATABASE_HOST ||
    process.env.AMPLIFY_BACKEND_URL ||
    process.env.DATABASE_URL?.startsWith("postgres"),
);

function resolveSqlitePath(rawUrl = process.env.DATABASE_URL || "file:./dev.db"): string {
  if (rawUrl === ":memory:" || rawUrl === "file::memory:") {
    return ":memory:";
  }
  const stripped = rawUrl.startsWith("file:") ? rawUrl.slice(5) : rawUrl;
  const withoutQuery = stripped.split("?")[0] || "./dev.db";
  return path.resolve(withoutQuery);
}

async function createSqliteDb() {
  const mod = await import("better-sqlite3");
  const Database = mod.default;
  const dbPath = resolveSqlitePath();
  if (dbPath !== ":memory:") {
    fsSync.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const instance = new Database(dbPath);
  instance.pragma("journal_mode = WAL");
  instance.pragma("foreign_keys = ON");
  instance.pragma("busy_timeout = 5000");
  return new Kysely<Record<string, unknown>>({
    dialect: new SqliteDialect({ database: instance }),
  });
}

export async function runMigrations() {
  if (isPostgresConfigured) {
    console.log("Skipping SQLite migrations because Postgres is configured.");
    return;
  }

  const db = await createSqliteDb();
  try {
    const migrator = new Migrator({
      db,
      provider: new FileMigrationProvider({
        fs,
        path,
        migrationFolder: path.resolve(process.cwd(), "sqlite-migrations"),
      }),
    });

    const { error, results } = await migrator.migrateToLatest();

    results?.forEach((it) => {
      if (it.status === "Success") {
        console.log(`migration "${it.migrationName}" was executed successfully`);
      } else if (it.status === "Error") {
        console.error(`failed to execute migration "${it.migrationName}"`);
      }
    });

    if (error) {
      console.error("failed to migrate");
      console.error(error);
      process.exit(1);
    }
  } finally {
    await db.destroy();
  }
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isCli) {
  runMigrations().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
