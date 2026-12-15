// Starts the local workbook-testing instance only.
// Refuses railway, a mismatched database, and DATABASE_URL.
// Normal application startup does not use this script.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { resolvePgConfig } from '../src/pgConfig.js';

const EXPECTED_DATABASE = 'stocktake_workbook_test';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function refuse(message) {
  console.error(message);
  process.exit(1);
}

if (String(process.env.DATABASE_URL || '').trim()) {
  refuse('Refusing to start: DATABASE_URL is set.');
}
if (String(process.env.PGHOST || '').trim() !== '127.0.0.1') {
  refuse('Refusing to start: the testing instance must use the local development tunnel.');
}
if (String(process.env.PGDATABASE || '').trim() !== EXPECTED_DATABASE) {
  refuse('Refusing to start: PGDATABASE is not the testing database.');
}
if (!String(process.env.BASIC_USER || '').trim() || !String(process.env.BASIC_PASS || '').trim()) {
  refuse('Refusing to start: local Basic Auth is not configured.');
}

const resolved = resolvePgConfig(process.env);
if (!resolved.ok) refuse('Refusing to start: database configuration is incomplete.');

const client = new pg.Client(resolved.config);
try {
  await client.connect();
  await client.query('BEGIN READ ONLY');
  const identity = await client.query('SELECT current_database() AS name');
  await client.query('COMMIT');
  const connected = identity.rows[0] ? String(identity.rows[0].name) : '';
  if (connected === 'railway' || connected !== EXPECTED_DATABASE) {
    refuse('Refusing to start: connected database does not match the testing database.');
  }
  console.log(`[stocktake-test] Connected database verified: ${connected}`);
} catch (error) {
  refuse(`Refusing to start: database identity could not be verified. ${error.code || ''}`.trim());
} finally {
  try { await client.end(); } catch { /* already closed */ }
}

const childEnv = { ...process.env, STOCKTAKE_TEST_DATABASE: EXPECTED_DATABASE };
delete childEnv.DATABASE_URL;

const child = spawn(process.execPath, ['src/index.js'], {
  cwd: root,
  env: childEnv,
  stdio: 'inherit',
});
child.on('exit', (code, signal) => {
  if (signal) process.exit(1);
  process.exit(code ?? 1);
});
