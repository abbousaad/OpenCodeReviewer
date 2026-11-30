import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

export function openDatabase(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(schema);
  return db;
}

/** Run `fn` inside a transaction and return its result. Calls can be nested. */
export function transaction(db, fn) {
  db.exec('SAVEPOINT tx');
  try {
    const result = fn();
    db.exec('RELEASE tx');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO tx');
    db.exec('RELEASE tx');
    throw error;
  }
}
