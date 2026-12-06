import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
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

// The admin UI: static files, no build step. serveStatic resolves paths
// relative to the working directory, so compute ours from this file.
const publicDir = relative(process.cwd(), fileURLToPath(new URL('../public', import.meta.url))) || '.';
const app = createApp(db);
app.use('/assets/*', serveStatic({ root: publicDir }));
app.get('/', serveStatic({ path: `${publicDir}/index.html` }));
app.get('/favicon.ico', (c) => c.body(null, 204)); // the page sets an inline SVG icon

const server = serve({ fetch: app.fetch, port }, () => {
  console.log(`${created ? 'Created and seeded' : 'Using existing'} database at ${dbPath}`);
  console.log(`Reconciled ${caughtUp.employeesChecked} employees as of ${caughtUp.asOf}: ${caughtUp.changes.length} assignment changes`);
  console.log(`Admin UI:  http://localhost:${port}/`);
  console.log(`API:       http://localhost:${port}/employees`);
  console.log(`Try: curl 'http://localhost:${port}/employees/e_arjun/policies?date=2026-12-20'`);
});
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(`Port ${port} is already in use. Start on another port, e.g. PORT=3001 npm start`);
  process.exit(1);
});
