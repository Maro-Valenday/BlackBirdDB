// Read-only inventory probe. Not part of the shipped cluster.
import { DatabaseSync } from 'node:sqlite';

const path = process.argv[2] ?? 'data/blackbird.db';
const db = new DatabaseSync(path, { readOnly: true });

const tables = db
  .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') ORDER BY name")
  .all() as Array<{ name: string; type: string }>;

for (const t of tables) {
  let count = 'n/a';
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM "${t.name}"`).get() as { c: number };
    count = String(row.c);
  } catch (e) {
    count = `ERR ${(e as Error).message}`;
  }
  console.log(`${t.type}\t${t.name}\t${count}`);
}

console.log('\n--- SCHEMA ---');
for (const t of tables) {
  const sql = db
    .prepare("SELECT sql FROM sqlite_master WHERE name = ? AND sql IS NOT NULL")
    .get(t.name) as { sql: string } | undefined;
  if (sql) console.log(`${sql.sql};\n`);
}

console.log('--- PRAGMA user_version ---');
console.log(JSON.stringify(db.prepare('PRAGMA user_version').get()));
console.log('--- PRAGMA journal_mode ---');
console.log(JSON.stringify(db.prepare('PRAGMA journal_mode').get()));