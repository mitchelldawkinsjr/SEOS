import Database from "better-sqlite3";
import { readFileSync, mkdirSync, copyFileSync, existsSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, "../../migrations");

function listMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort();
}

function migrationVersion(filename) {
  return Number(filename.split("_")[0]);
}

// better-sqlite3 11 aborts the process on Node 24 when V8 collects a Statement
// (Statement::~Statement -> RemoveEnvironmentCleanupHook: env != nullptr), so
// statements are cached per SQL and their dbs pinned here: none is ever collected.
// shortcut: retains one Statement per distinct SQL per opened db; drop once better-sqlite3 >= 12.
const PINNED_DBS = new Set();

export function openV2Db(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  const statements = new Map();
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    let stmt = statements.get(sql);
    if (!stmt) statements.set(sql, (stmt = prepare(sql)));
    return stmt;
  };
  // The stock pragma() prepares a fresh native Statement per call, bypassing the cache.
  db.pragma = (source, { simple = false } = {}) => {
    const stmt = db.prepare(`PRAGMA ${source}`);
    if (!stmt.reader) return stmt.run(), [];
    return simple ? stmt.pluck(true).get() : stmt.pluck(false).all();
  };
  PINNED_DBS.add(db);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  const hasMeta = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'")
    .get();
  if (!hasMeta) {
    db.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?)").run("0");
  }

  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  let current = Number(row?.value || 0);
  for (const file of listMigrations()) {
    const ver = migrationVersion(file);
    if (ver <= current) continue;
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
    db.prepare(
      "INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(ver));
    current = ver;
  }
  return db;
}

/**
 * Consistent online snapshot (SQLite backup API, safe under WAL while writing),
 * one file per UTC day, newest `keep` kept. Pair with restoreV2Db.
 */
export async function backupV2Db(db, dir, { keep = 14, now = new Date() } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `seos-v2-${now.toISOString().slice(0, 10)}.sqlite`);
  await db.backup(file);
  const old = readdirSync(dir)
    .filter((f) => /^seos-v2-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f))
    .sort()
    .slice(0, -keep);
  for (const f of old) unlinkSync(join(dir, f));
  return file;
}

/** E20: restore a closed backup file into a fresh db path, then open. */
export function restoreV2Db(backupPath, targetPath) {
  if (!existsSync(backupPath)) {
    throw new Error(`backup missing: ${backupPath}`);
  }
  mkdirSync(dirname(targetPath), { recursive: true });
  copyFileSync(backupPath, targetPath);
  return openV2Db(targetPath);
}

export function withTransaction(db, fn) {
  const run = db.transaction(fn);
  return run();
}
