// Synthetic disposable dataset. Local cluster only. Never reads DATABASE_URL.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { CREATE_STATEMENTS } from '../src/schema.js';
import { performInventoryAdd } from '../src/inventoryAddService.js';
import { inventoryAddLockKeys, partTokensInText } from '../src/inventoryAddMatching.js';
import { FIND_INVENTORY_ADD_CANDIDATES_SQL } from '../src/inventoryAddSubmissions.js';

const { Client } = pg;
const port = String(process.env.PGPORT || '').trim();
const user = process.env.USER || 'postgres';
const DATABASE = 'inventory_add_perf';
if (!port || ['5432', '54331', '54332'].includes(port)) {
  throw new Error('Set PGPORT to a disposable local cluster before running this test.');
}

function config(database) {
  return {
    connectionString: `postgres://${encodeURIComponent(user)}@127.0.0.1:${port}/${database}?sslmode=disable`,
  };
}

function msSince(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function request(overrides) {
  return {
    submissionId: crypto.randomUUID(),
    prefix: 'S',
    code: 'PART-000010',
    codeNorm: 'PART-000010',
    name: '',
    quantity: 1,
    notes: 'SRGKY',
    onEbay: false,
    cost: 0,
    retail: 0,
    fees: 0,
    postage: 0,
    battery_health: null,
    server_cpu_1: null,
    server_cpu_2: null,
    server_ram: null,
    server_hdd: null,
    pickId: null,
    createSeparate: false,
    confirmationNonce: '',
    ...overrides,
  };
}

async function timedAdd(input) {
  const worker = new Client(config(DATABASE));
  await worker.connect();
  const start = process.hrtime.bigint();
  try {
    await worker.query('BEGIN');
    const result = await performInventoryAdd((text, params) => worker.query(text, params), input);
    await worker.query('COMMIT');
    return { ms: msSince(start), result };
  } catch (err) {
    try {
      await worker.query('ROLLBACK');
    } catch {
      // Keep the original error.
    }
    err.elapsedMs = msSince(start);
    throw err;
  } finally {
    await worker.end();
  }
}

const admin = new Client(config('postgres'));
await admin.connect();
const where = await admin.query('SELECT inet_server_addr()::text AS addr');
if (!String(where.rows[0].addr || '').startsWith('127.0.0.1')) {
  await admin.end();
  throw new Error('Refusing to build the synthetic dataset on a non-local server.');
}
await admin.query(
  `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
  [DATABASE]
);
await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
await admin.query(`CREATE DATABASE ${DATABASE}`);
await admin.end();

const client = new Client(config(DATABASE));
await client.connect();
const report = {};
try {
  for (const statement of CREATE_STATEMENTS) await client.query(statement);
  await client.query(`
    INSERT INTO products (sku, name, code, notes, quantity, retail)
    SELECT
      'S' || lpad(i::text, 4, '0'),
      CASE
        WHEN i BETWEEN 20 AND 44 THEN 'SHARED-100001 variant ' || i
        WHEN i <= 1400 THEN 'PART-' || lpad(i::text, 6, '0')
        ELSE 'Described motherboard ' || i
      END,
      CASE WHEN i <= 1400 THEN NULL ELSE 'CODE-' || lpad(i::text, 6, '0') END,
      CASE WHEN i % 2 = 0 THEN 'SRGKY' ELSE 'SRGKZ' END,
      CASE WHEN i % 5 = 0 THEN 0 ELSE (i % 4) END,
      12.50
    FROM generate_series(1, 1500) AS i
  `);
  await client.query(`
    INSERT INTO products (sku, name, code, notes, quantity, retail)
    SELECT
      prefix || lpad(n::text, 4, '0'),
      prefix || '-ITEM-' || lpad(n::text, 6, '0'),
      prefix || '-CODE-' || lpad(n::text, 6, '0'),
      NULL,
      CASE WHEN n % 4 = 0 THEN 0 ELSE 2 END,
      9.99
    FROM unnest(ARRAY['A', 'B', 'D', 'F', 'G']) AS prefix
    CROSS JOIN generate_series(1, 320) AS n
  `);
  const counts = await client.query(`
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE sku LIKE 'S%')::int AS category_s,
      count(*) FILTER (WHERE sku LIKE 'S%' AND (code IS NULL OR btrim(code) = ''))::int AS blank_s
    FROM products
  `);
  report.dataset = counts.rows[0];
  assert.equal(report.dataset.total, 3100);
  assert.equal(report.dataset.category_s, 1500);
  assert.equal(report.dataset.blank_s, 1400);

  async function candidateQuery(code) {
    const tokens = partTokensInText(code);
    const start = process.hrtime.bigint();
    const { rows } = await client.query(FIND_INVENTORY_ADD_CANDIDATES_SQL, [
      'S',
      code.toUpperCase().replace(/[^A-Z0-9]/g, ''),
      tokens,
    ]);
    return { ms: msSince(start), rows: rows.length };
  }
  report.exactCandidateQuery = await candidateQuery('PART-000010');
  report.possibleCandidateQuery = await candidateQuery('PART-000010 - BIOS PASSWORD');
  report.overlapCandidateQuery = await candidateQuery('SHARED-100001 variant 20');
  report.exactLockKeys = inventoryAddLockKeys({
    prefix: 'S',
    code: 'PART-000010',
    matches: [{ id: 1, sku: 'S0010', code: null, name: 'PART-000010' }],
  }).length;
  report.overlapLockKeys = inventoryAddLockKeys({
    prefix: 'S',
    code: 'SHARED-100001',
    matches: Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      sku: `S${String(index + 1).padStart(4, '0')}`,
      code: null,
      name: `SHARED-100001 variant ${index}`,
    })),
  }).length;

  const exact = await timedAdd(request({}));
  report.exactMatchMs = exact.ms;
  assert.equal(exact.result.status, 200);
  const possible = await timedAdd(request({
    code: 'PART-000010 - BIOS PASSWORD',
    codeNorm: 'PART-000010 - BIOS PASSWORD',
  }));
  report.possibleMatchMs = possible.ms;
  assert.equal(possible.result.status, 409);
  const created = await timedAdd(request({
    prefix: 'B',
    code: 'NEW-PERF-100001',
    codeNorm: 'NEW-PERF-100001',
    notes: null,
  }));
  report.createMs = created.ms;
  assert.match(created.result.body.message, /CREATED/);

  const sameStarted = process.hrtime.bigint();
  const same = await Promise.all(
    Array.from({ length: 8 }, (_, index) => timedAdd(request({
      prefix: 'P',
      code: `SAME-CAT-${100000 + index}`,
      codeNorm: `SAME-CAT-${100000 + index}`,
      notes: null,
    })))
  );
  report.sameCategoryEightMs = msSince(sameStarted);
  report.sameCategorySlowestMs = Math.max(...same.map((item) => item.ms));
  assert.equal(same.every((item) => item.result.status === 200), true);

  const differentStarted = process.hrtime.bigint();
  const prefixes = ['A', 'B', 'D', 'F', 'G', 'H', 'P', 'R'];
  const different = await Promise.all(
    prefixes.map((prefix) => timedAdd(request({
      prefix,
      code: `${prefix}-DIFF-100001`,
      codeNorm: `${prefix}-DIFF-100001`,
      notes: null,
    })))
  );
  report.differentCategoryEightMs = msSince(differentStarted);
  report.differentCategorySlowestMs = Math.max(...different.map((item) => item.ms));
  assert.equal(different.every((item) => item.result.status === 200), true);

  const holder = new Client(config(DATABASE));
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query(`SELECT pg_advisory_xact_lock(hashtext('inventory-add'), hashtext('cat:S|sku-alloc'))`);
  const waiting = timedAdd(request({
    code: 'PART-000012',
    codeNorm: 'PART-000012',
  }));
  let sawWait = false;
  for (let attempt = 0; attempt < 100 && !sawWait; attempt += 1) {
    const waitingLocks = await client.query(
      `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
    );
    sawWait = waitingLocks.rows[0].n > 0;
    if (!sawWait) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(sawWait, true);
  const waitStarted = process.hrtime.bigint();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await holder.query('COMMIT');
  await holder.end();
  const waited = await waiting;
  report.lockWaitMs = msSince(waitStarted);
  report.lockWaitAddMs = waited.ms;
  assert.equal(waited.result.status, 200);
  assert.equal(report.lockWaitMs >= 250, true);

  let deadlocks = 0;
  for (let round = 0; round < 10; round += 1) {
    const sku = 'B' + String(100 + round).padStart(4, '0');
    const edit = (async () => {
      const worker = new Client(config(DATABASE));
      await worker.connect();
      try {
        await worker.query('BEGIN');
        await worker.query('SELECT id FROM products WHERE sku = $1 FOR UPDATE', [sku]);
        await worker.query('SELECT pg_sleep(0.05)');
        await worker.query('UPDATE products SET quantity = quantity + 1 WHERE sku = $1', [sku]);
        await worker.query('COMMIT');
      } catch (err) {
        if (err.code === '40P01') deadlocks += 1;
        try { await worker.query('ROLLBACK'); } catch { /* already closed */ }
        throw err;
      } finally {
        await worker.end();
      }
    })();
    const add = timedAdd(request({
      prefix: 'B',
      code: `B-CODE-${String(100 + round).padStart(6, '0')}`,
      codeNorm: `B-CODE-${String(100 + round).padStart(6, '0')}`,
      notes: null,
    }));
    const results = await Promise.allSettled([edit, add]);
    if (results.some((item) => item.status === 'rejected' && item.reason && item.reason.code === '40P01')) {
      deadlocks += 1;
    }
  }
  report.deadlocks = deadlocks;
  assert.equal(deadlocks, 0);

  const sample = await client.query(`SELECT quantity FROM products WHERE sku = 'S0010'`);
  report.exactQuantityAfter = Number(sample.rows[0].quantity);
  console.log(JSON.stringify(report));
} finally {
  await client.end();
  const cleanup = new Client(config('postgres'));
  await cleanup.connect();
  await cleanup.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [DATABASE]
  );
  await cleanup.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await cleanup.end();
}
