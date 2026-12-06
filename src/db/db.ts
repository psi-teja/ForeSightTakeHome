import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const SCHEMA = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

/** Opens (and if new, creates) the database. `created` tells the caller to seed. */
export function openDb(path: string): { db: Db; created: boolean } {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rule'").get();
  if (!exists) db.exec(SCHEMA);
  return { db, created: !exists };
}

let savepointSeq = 0;

/**
 * Runs fn atomically. Uses savepoints so calls nest: a command can wrap
 * "write + reconcile + audit" in one tx even though each piece also uses
 * tx on its own. node:sqlite has no transaction helper; this is one.
 */
export function tx<T>(db: Db, fn: () => T): T {
  const name = `sp_${++savepointSeq}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (err) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw err;
  }
}
