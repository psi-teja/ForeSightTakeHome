import { serve } from '@hono/node-server';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { createApp, utcToday } from './api/app.ts';
import { openDb } from './db/db.ts';
import { seed } from './db/seed.ts';
import { reconcile } from './services/reconcile.ts';

const dbPath = process.env.DB_PATH ?? 'data/app.db';
const port = Number(process.env.PORT ?? 3000);

if (process.argv.includes('--reset')) {
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
}
mkdirSync(dirname(dbPath), { recursive: true });

const { db, created } = openDb(dbPath);
if (created) seed(db);

// Catch-up on boot: applies anything that came into effect while the
// server was down (tenure milestones, future-dated changes). In production
// this is the daily job; POST /reconcile is its entry point.
const caughtUp = reconcile(db, null, utcToday(), { actor: 'system:startup', reason: 'catch-up reconcile on boot' });

const server = serve({ fetch: createApp(db).fetch, port }, () => {
  console.log(`${created ? 'Created and seeded' : 'Using existing'} database at ${dbPath}`);
  console.log(`Reconciled ${caughtUp.employeesChecked} employees as of ${caughtUp.asOf}: ${caughtUp.changes.length} assignment changes`);
  console.log(`Listening on http://localhost:${port}`);
  console.log(`Try: curl 'http://localhost:${port}/employees/e_bob/policies?date=2026-12-20'`);
});
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(`Port ${port} is already in use. Start on another port, e.g. PORT=3001 npm start`);
  process.exit(1);
});
