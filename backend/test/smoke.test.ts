import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

describe('toolchain smoke test', () => {
  it('better-sqlite3 loads and runs a transaction', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const insert = db.prepare('INSERT INTO t (v) VALUES (?)');
    db.transaction(() => {
      insert.run('a');
      insert.run('b');
    })();
    const row = db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number };
    expect(row.n).toBe(2);
    db.close();
  });
});
