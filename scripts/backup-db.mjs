import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";

const log = (msg) => console.log(`[backup] ${msg}`);

function databaseFile() {
  const url = process.env.DATABASE_URL ?? "";
  if (!url.startsWith("file:")) return null;
  const path = url.slice("file:".length).split("?")[0];
  return isAbsolute(path) ? path : resolve(path);
}

function migrationsInImage() {
  const dir = process.env.MIGRATIONS_DIR ?? "sqlite-migrations";
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|js|mjs)$/.test(entry.name))
    .map((entry) => entry.name.replace(/\.(ts|js|mjs)$/, ""))
    .sort();
}

function appliedMigrations(db) {
  try {
    return db
      .prepare(`SELECT "name" FROM "kysely_migration"`)
      .all()
      .map((row) => row.name);
  } catch {
    return [];
  }
}

function timestamp(date) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
  );
}

function parseSnapshotName(name, prefix) {
  const stem = name.slice(prefix.length, -".db".length);
  const match = stem.match(/^(\d{8}-\d{6})(?:-(\d+))?$/);
  if (!match) return null;
  return {
    base: match[1],
    seq: match[2] ? Number.parseInt(match[2], 10) : 1,
  };
}

function compareSnapshots(prefix) {
  return (a, b) => {
    const pa = parseSnapshotName(a, prefix);
    const pb = parseSnapshotName(b, prefix);
    if (pa && pb) {
      if (pa.base !== pb.base) return pa.base < pb.base ? -1 : 1;
      if (pa.seq !== pb.seq) return pa.seq - pb.seq;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  };
}

async function main() {
  const file = databaseFile();
  if (!file) return log("DATABASE_URL is not a SQLite file; nothing to do.");
  if (!existsSync(file) || statSync(file).size === 0) {
    return log("No database yet; nothing to back up.");
  }

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const applied = new Set(appliedMigrations(db));
    const pending = migrationsInImage().filter((name) => !applied.has(name));
    if (pending.length === 0) return log("Database is up to date; no snapshot needed.");

    const dir = join(dirname(file), "backups");
    mkdirSync(dir, { recursive: true });

    const stem = basename(file, extname(file));
    const prefix = `${stem}-`;
    const stamp = timestamp(new Date());
    let target = join(dir, `${prefix}${stamp}.db`);
    for (let n = 2; existsSync(target); n++) {
      target = join(dir, `${prefix}${stamp}-${n}.db`);
    }

    const tmpTarget = `${target}.tmp.${process.pid}`;
    try {
      db.exec(`VACUUM INTO '${tmpTarget.replaceAll("'", "''")}'`);
      renameSync(tmpTarget, target);
    } catch (err) {
      if (existsSync(tmpTarget)) {
        try {
          unlinkSync(tmpTarget);
        } catch {}
      }
      throw err;
    }
    log(`${pending.length} pending migration(s); snapshot written to ${target}`);

    const keep = Math.max(1, Number.parseInt(process.env.DB_BACKUP_KEEP ?? "5", 10) || 5);
    const snapshots = readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".db"))
      .sort(compareSnapshots(prefix));
    for (const name of snapshots.slice(0, Math.max(0, snapshots.length - keep))) {
      unlinkSync(join(dir, name));
      log(`Removed old snapshot ${name}`);
    }
  } finally {
    db.close();
  }
}

try {
  await main();
} catch (err) {
  console.error(`[backup] Could not snapshot the database: ${err?.message ?? err}`);
  if (process.env.SKIP_DB_BACKUP === "1") {
    console.error("[backup] SKIP_DB_BACKUP=1 is set; continuing without a snapshot.");
  } else {
    console.error("[backup] Not starting without a snapshot.");
    process.exit(1);
  }
}
