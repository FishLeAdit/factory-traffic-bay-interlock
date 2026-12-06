// Developer tool: deletes the local SQLite database so the next start seeds a fresh junction-a.
//
// This is deliberately NOT an API endpoint or a UI button. Inside the product the audit log is
// immutable (SQLite triggers abort UPDATE/DELETE); wiping history is only possible from outside
// the running system, by someone with access to the files, exactly like deleting them by hand.
//
// Usage: npm run db:reset   (stop `npm run dev` first). Honours DB_PATH and PORT like the server.
import { existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dbPath = process.env.DB_PATH ?? fileURLToPath(new URL('../data/interlock.db', import.meta.url));
const port = Number(process.env.PORT ?? 3001);

// Refuse while the server is up: it holds the file open and would keep running on stale state.
try {
  const res = await fetch(`http://localhost:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
  if (res.ok) {
    console.error(`The backend is running on :${port}. Stop it (Ctrl+C on npm run dev) and run this again.`);
    process.exit(1);
  }
} catch {
  // Not reachable: good, nothing is using the database.
}

const files = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((f) => existsSync(f));
if (files.length === 0) {
  console.log(`No database at ${dbPath}; nothing to reset.`);
  process.exit(0);
}
for (const f of files) rmSync(f);
console.log(`Deleted ${files.length} file(s):\n  ${files.join('\n  ')}\nThe next start seeds a fresh junction-a.`);
