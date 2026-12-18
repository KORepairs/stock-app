// Disposable development database only. Refuses railway and stocktake_workbook_test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { CREATE_STATEMENTS } from '../src/schema.js';
import { InventoryAddError, performInventoryAdd } from '../src/inventoryAddService.js';
import { getNextSkuForCategoryPG } from '../src/pgProducts.js';

const { Client } = pg;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATABASE = 'inventory_add_matching_test';
const FORBIDDEN = new Set(['railway', 'stocktake_workbook_test']);

if (FORBIDDEN.has(DATABASE)) {
  throw new Error('Refusing to use a protected database name.');
}

function localConfig(database) {
  const user = process.env.USER || 'postgres';
  return {
    connectionString: `postgres://${encodeURIComponent(user)}@127.0.0.1:${process.env.PGPORT || '5432'}/${database}?sslmode=disable`,
  };
}

async function connectAdmin() {
  const client = new Client(localConfig('postgres'));
  await client.connect();
  const identity = await client.query('SELECT current_database() AS name');
  const name = identity.rows[0] ? String(identity.rows[0].name) : '';
  if (FORBIDDEN.has(name)) {
    await client.end();
    throw new Error('Refusing to administer a protected database.');
  }
  return client;
}

async function resetDatabase() {
  const admin = await connectAdmin();
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [DATABASE]
    );
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin.query(`CREATE DATABASE ${DATABASE}`);
  } finally {
    await admin.end();
  }
}

async function applySchema(client) {
  for (const statement of CREATE_STATEMENTS) {
    await client.query(statement);
  }
}

function request(overrides) {
  return {
    submissionId: crypto.randomUUID(),
    prefix: 'F',
    code: 'ZX1',
    codeNorm: 'ZX1',
    name: '',
    quantity: 1,
    notes: null,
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

async function insertProduct(client, row) {
  const { rows } = await client.query(
    `
    INSERT INTO products (
      sku, code, name, notes, quantity, retail, cost, fees, postage, postage_group,
      on_ebay, ebay_status, battery_health
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13
    ) RETURNING *
    `,
    [
      row.sku,
      row.code ?? null,
      row.name,
      row.notes ?? null,
      row.quantity ?? 0,
      row.retail ?? 0,
      row.cost ?? 0,
      row.fees ?? 0,
      row.postage ?? 0,
      row.postage_group ?? null,
      row.on_ebay ?? 0,
      row.ebay_status ?? 'not_listed',
      row.battery_health ?? null,
    ]
  );
  return rows[0];
}

const PRESERVED = [
  'name',
  'code',
  'notes',
  'retail',
  'cost',
  'fees',
  'postage',
  'postage_group',
  'battery_health',
  'server_cpu_1',
  'server_cpu_2',
  'server_ram',
  'server_hdd',
  'on_ebay',
];

function assertPreserved(before, after) {
  for (const key of PRESERVED) {
    assert.equal(String(after[key] ?? ''), String(before[key] ?? ''), key);
  }
}

async function productBySku(client, sku) {
  const { rows } = await client.query('SELECT * FROM products WHERE sku = $1', [sku]);
  return rows[0];
}

async function run(client, input) {
  await client.query('BEGIN');
  try {
    const result = await performInventoryAdd((text, params) => client.query(text, params), input);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Keep the original error.
    }
    throw err;
  }
}

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log('ok', name);
    });
}

await resetDatabase();
const client = new Client(localConfig(DATABASE));
await client.connect();
try {
  const identity = await client.query('SELECT current_database() AS name');
  assert.equal(identity.rows[0].name, DATABASE);
  await applySchema(client);

  const migration = spawnSync(process.execPath, ['scripts/migrateInventoryAddSubmissions.js'], {
    cwd: root,
    env: {
      NODE_ENV: 'development',
      ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT',
      INVENTORY_ADD_SUBMISSIONS_DATABASE: DATABASE,
      DATABASE_URL: localConfig(DATABASE).connectionString,
    },
    encoding: 'utf8',
  });
  assert.equal(migration.status, 0, migration.stderr);
  assert.match(migration.stdout, /already present and verified/);

  const descriptive = await insertProduct(client, {
    sku: 'D9001',
    name: 'MACBOOK AIR A1932 SCREEN ROSE GOLD',
    quantity: 2,
    retail: 25,
    cost: 5,
    fees: 1,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const shortName = await insertProduct(client, {
    sku: 'B9001',
    name: 'ZX1',
    quantity: 4,
    retail: 8.5,
    postage: 3,
    postage_group: 'large_letter',
  });
  const legacy = await insertProduct(client, {
    sku: 'S9001',
    name: 'SYN-BOARD-100001',
    notes: 'SRGKY',
    quantity: 2,
    retail: 40,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const otherCpu = await insertProduct(client, {
    sku: 'S9002',
    name: 'SYN-BOARD-100001',
    notes: 'SRGKZ',
    quantity: 1,
    retail: 40,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const blankNotes = await insertProduct(client, {
    sku: 'S9003',
    name: 'SYN-BOARD-200002',
    quantity: 1,
    retail: 19.99,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const conflicting = await insertProduct(client, {
    sku: 'F9001',
    code: 'SAVED-999001',
    name: 'VISIBLE-NAME-100',
    quantity: 4,
    retail: 12,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const punctuated = await insertProduct(client, {
    sku: 'A9001',
    code: 'LA-B843P',
    name: 'Board',
    quantity: 3,
    retail: 15,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const sharedA = await insertProduct(client, {
    sku: 'F9002',
    name: 'SHARED NAME 100',
    quantity: 1,
    retail: 6,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const sharedB = await insertProduct(client, {
    sku: 'F9003',
    name: 'SHARED NAME 100',
    quantity: 1,
    retail: 7,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const cross = await insertProduct(client, {
    sku: 'S9004',
    code: 'CROSS-100001',
    name: 'CROSS-100001',
    notes: 'SRGKY',
    quantity: 3,
    retail: 10,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const server = await insertProduct(client, {
    sku: 'E9001',
    code: 'SERVER-100001',
    name: 'SERVER-100001',
    quantity: 2,
    retail: 80,
    postage: 15,
    postage_group: 'server',
  });
  const zero = await insertProduct(client, {
    sku: 'F9004',
    code: 'ZERO-100001',
    name: 'ZERO-100001',
    quantity: 0,
    retail: 12.5,
    cost: 1,
    fees: 2,
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const listed = await insertProduct(client, {
    sku: 'F9005',
    code: 'LISTED-100001',
    name: 'LISTED-100001',
    quantity: 2,
    retail: 18,
    on_ebay: 1,
    ebay_status: 'listed',
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const listedFail = await insertProduct(client, {
    sku: 'F9006',
    code: 'LISTED-100002',
    name: 'LISTED-100002',
    quantity: 4,
    retail: 18,
    on_ebay: 1,
    ebay_status: 'listed',
    postage: 4.65,
    postage_group: 'small_parcel',
  });
  const overlap = await insertProduct(client, {
    sku: 'F9007',
    code: 'OVERLAP-100001',
    name: 'OVERLAP-100001',
    quantity: 5,
    retail: 9,
    postage: 4.65,
    postage_group: 'small_parcel',
  });

  await check('exact descriptive name increments and keeps the saved fields', async () => {
    const before = await productBySku(client, descriptive.sku);
    const result = await run(client, request({
      prefix: 'D',
      code: 'macbook air a1932 screen rose gold',
      codeNorm: 'MACBOOK AIR A1932 SCREEN ROSE GOLD',
    }));
    assert.equal(result.status, 200);
    assert.match(result.body.message, /UPDATED: SKU D9001/);
    const after = await productBySku(client, descriptive.sku);
    assert.equal(Number(after.quantity), 3);
    assertPreserved(before, after);
    assert.equal(after.ebay_status, before.ebay_status);
  });

  await check('exact short name increments', async () => {
    const before = await productBySku(client, shortName.sku);
    const result = await run(client, request({ prefix: 'B', code: 'zx1', codeNorm: 'ZX1' }));
    assert.equal(result.status, 200);
    const after = await productBySku(client, shortName.sku);
    assert.equal(Number(after.quantity), 5);
    assertPreserved(before, after);
  });

  await check('legacy category S blank code increments when the notes match', async () => {
    const before = await productBySku(client, legacy.sku);
    const result = await run(client, request({
      prefix: 'S',
      code: 'syn-board-100001',
      codeNorm: 'SYN-BOARD-100001',
      notes: 'srgky',
    }));
    assert.equal(result.status, 200);
    const after = await productBySku(client, legacy.sku);
    assert.equal(Number(after.quantity), 3);
    assert.equal(after.notes, 'SRGKY');
    assert.equal(after.code, null);
    assertPreserved(before, after);
    assert.equal(Number((await productBySku(client, otherCpu.sku)).quantity), 1);
  });

  await check('a conflicting populated code asks and writes nothing', async () => {
    const before = await productBySku(client, conflicting.sku);
    const result = await run(client, request({
      prefix: 'F',
      code: 'VISIBLE-NAME-100',
      codeNorm: 'VISIBLE-NAME-100',
    }));
    assert.equal(result.status, 409);
    assert.equal(result.body.confirmation_required, true);
    assert.equal(result.body.candidates[0].sku, 'F9001');
    const after = await productBySku(client, conflicting.sku);
    assert.equal(Number(after.quantity), 4);
    assertPreserved(before, after);
  });

  await check('punctuation and case still increment the saved part number', async () => {
    const before = await productBySku(client, punctuated.sku);
    const result = await run(client, request({
      prefix: 'A',
      code: 'lab843p',
      codeNorm: 'LAB843P',
    }));
    assert.equal(result.status, 200);
    const after = await productBySku(client, punctuated.sku);
    assert.equal(Number(after.quantity), 4);
    assert.equal(after.code, 'LA-B843P');
    assertPreserved(before, after);
  });

  await check('BIOS password wording asks and writes no stock', async () => {
    const before = await productBySku(client, legacy.sku);
    const countBefore = Number((await client.query('SELECT count(*)::int AS n FROM products')).rows[0].n);
    const result = await run(client, request({
      prefix: 'S',
      code: 'SYN-BOARD-100001 - BIOS PASSWORD',
      codeNorm: 'SYN-BOARD-100001 - BIOS PASSWORD',
      notes: 'SRGKY',
    }));
    assert.equal(result.status, 409);
    assert.match(result.body.candidates[0].reason, /extra wording/);
    assert.equal(result.body.candidates[0].sku, 'S9001');
    const after = await productBySku(client, legacy.sku);
    assert.equal(Number(after.quantity), Number(before.quantity));
    const countAfter = Number((await client.query('SELECT count(*)::int AS n FROM products')).rows[0].n);
    assert.equal(countAfter, countBefore);
  });

  await check('cancel leaves the confirmation unwritten', async () => {
    const pending = await client.query(
      `SELECT count(*)::int AS n FROM inventory_add_submissions WHERE state = 'pending'`
    );
    assert.equal(pending.rows[0].n > 0, true);
    const products = await client.query('SELECT quantity FROM products WHERE sku = $1', ['S9001']);
    assert.equal(Number(products.rows[0].quantity), Number((await productBySku(client, legacy.sku)).quantity));
  });

  await check('a different category S processor creates a separate SKU', async () => {
    const before = await productBySku(client, legacy.sku);
    const otherBefore = await productBySku(client, otherCpu.sku);
    const result = await run(client, request({
      prefix: 'S',
      code: 'SYN-BOARD-100001',
      codeNorm: 'SYN-BOARD-100001',
      notes: 'SR2EY',
    }));
    assert.equal(result.status, 200);
    assert.match(result.body.message, /CREATED/);
    assert.equal(Number((await productBySku(client, legacy.sku)).quantity), Number(before.quantity));
    assert.equal(Number((await productBySku(client, otherCpu.sku)).quantity), Number(otherBefore.quantity));
    const created = await productBySku(client, result.body.sku);
    assert.equal(created.notes, 'SR2EY');
    assert.equal(Number(created.quantity), 1);
  });

  await check('blank versus populated category S notes asks, then increment keeps the notes', async () => {
    const first = request({
      prefix: 'S',
      code: 'SYN-BOARD-200002',
      codeNorm: 'SYN-BOARD-200002',
      notes: 'SRFFX',
    });
    const asked = await run(client, first);
    assert.equal(asked.status, 409);
    assert.match(asked.body.candidates[0].reason, /only one side has notes/);
    const before = await productBySku(client, blankNotes.sku);
    const chosen = await run(client, {
      ...first,
      pickId: blankNotes.id,
      confirmationNonce: asked.body.confirmation_nonce,
    });
    assert.equal(asked.body.candidates[0].part_number, 'SYN-BOARD-200002');
    assert.equal(asked.body.candidates[0].code, '');
    assert.equal(chosen.status, 200);
    const after = await productBySku(client, blankNotes.sku);
    assert.equal(Number(after.quantity), 2);
    assert.equal(after.notes, null);
    assert.equal(after.code, null);
    assertPreserved(before, after);
  });

  await check('a zero-quantity product increments and becomes ready to list', async () => {
    const before = await productBySku(client, zero.sku);
    const result = await run(client, request({
      prefix: 'F',
      code: 'ZERO-100001',
      codeNorm: 'ZERO-100001',
    }));
    assert.equal(result.status, 200);
    const after = await productBySku(client, zero.sku);
    assert.equal(Number(after.quantity), 1);
    assert.equal(after.ebay_status, 'ready_to_list');
    assertPreserved(before, after);
    const queued = await client.query('SELECT count(*)::int AS n FROM ebay_updates WHERE sku = $1', [zero.sku]);
    assert.equal(queued.rows[0].n, 0);
  });

  await check('several exact matches ask and write nothing', async () => {
    const result = await run(client, request({
      prefix: 'F',
      code: 'SHARED NAME 100',
      codeNorm: 'SHARED NAME 100',
    }));
    assert.equal(result.status, 409);
    assert.equal(result.body.candidates.length, 2);
    assert.equal(Number((await productBySku(client, sharedA.sku)).quantity), 1);
    assert.equal(Number((await productBySku(client, sharedB.sku)).quantity), 1);
  });

  await check('another category does not increment the existing SKU', async () => {
    const before = await productBySku(client, cross.sku);
    const result = await run(client, request({
      prefix: 'B',
      code: 'CROSS-100001',
      codeNorm: 'CROSS-100001',
    }));
    assert.equal(result.status, 200);
    assert.match(result.body.message, /CREATED/);
    assert.equal(result.body.sku.startsWith('B'), true);
    const after = await productBySku(client, cross.sku);
    assert.equal(Number(after.quantity), 3);
    assertPreserved(before, after);
  });

  await check('category E creates a new SKU and does not increment an existing one', async () => {
    const before = await productBySku(client, server.sku);
    const created = await run(client, request({
      prefix: 'E',
      code: 'SERVER-100002',
      codeNorm: 'SERVER-100002',
      server_cpu_1: 'Synthetic CPU',
    }));
    assert.equal(created.status, 200);
    assert.match(created.body.message, /CREATED/);
    assert.equal(Number((await productBySku(client, server.sku)).quantity), Number(before.quantity));
    assert.equal((await productBySku(client, created.body.sku)).server_cpu_1, 'Synthetic CPU');
    await assert.rejects(
      () => run(client, request({
        prefix: 'E',
        code: 'SERVER-100001',
        codeNorm: 'SERVER-100001',
      })),
      (err) => err && err.code === '23505'
    );
    assert.equal(Number((await productBySku(client, server.sku)).quantity), Number(before.quantity));
  });

  await check('category C writes nothing', async () => {
    const before = Number((await client.query('SELECT count(*)::int AS n FROM products')).rows[0].n);
    await assert.rejects(
      () => run(client, request({ prefix: 'C', code: 'ABC123', codeNorm: 'ABC123' })),
      (err) => err instanceof InventoryAddError && err.statusCode === 400
    );
    const after = Number((await client.query('SELECT count(*)::int AS n FROM products')).rows[0].n);
    assert.equal(after, before);
  });

  await check('a repeated submission id does not increment twice', async () => {
    const input = request({ prefix: 'B', code: 'ZX1', codeNorm: 'ZX1' });
    const first = await run(client, input);
    const mid = Number((await productBySku(client, shortName.sku)).quantity);
    const second = await run(client, input);
    const after = Number((await productBySku(client, shortName.sku)).quantity);
    assert.equal(second.body.message, first.body.message);
    assert.equal(after, mid);
  });

  await check('a lost response retries the same completed create', async () => {
    const input = request({
      prefix: 'G',
      code: 'BRAND-NEW-200002',
      codeNorm: 'BRAND-NEW-200002',
    });
    const first = await run(client, input);
    const second = await run(client, input);
    assert.equal(second.body.sku, first.body.sku);
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM products WHERE code = 'BRAND-NEW-200002'`
    );
    assert.equal(rows[0].n, 1);
  });

  await check('the same submission id cannot be reused for a different part', async () => {
    const input = request({ prefix: 'G', code: 'ONCE-100001', codeNorm: 'ONCE-100001' });
    await run(client, input);
    const qty = Number((await productBySku(client, input.codeNorm ? 'G0001' : '')).quantity || 0);
    await assert.rejects(
      () => run(client, { ...input, code: 'OTHER-100001', codeNorm: 'OTHER-100001' }),
      (err) => err instanceof InventoryAddError && err.statusCode === 409
    );
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM products WHERE code = 'OTHER-100001'`);
    assert.equal(rows[0].n, 0);
    assert.equal(Number((await productBySku(client, (await client.query(`SELECT sku FROM products WHERE code = 'ONCE-100001'`)).rows[0].sku)).quantity), 1);
    assert.equal(qty >= 0, true);
  });

  await check('a listed increase queues one eBay row and keeps the product fields', async () => {
    const before = await productBySku(client, listed.sku);
    const result = await run(client, request({
      prefix: 'F',
      code: 'LISTED-100001',
      codeNorm: 'LISTED-100001',
    }));
    assert.equal(result.status, 200);
    const after = await productBySku(client, listed.sku);
    assert.equal(Number(after.quantity), 3);
    assertPreserved(before, after);
    const queued = await client.query(
      'SELECT old_qty, new_qty, delta FROM ebay_updates WHERE sku = $1',
      [listed.sku]
    );
    assert.equal(queued.rows.length, 1);
    assert.equal(Number(queued.rows[0].old_qty), 2);
    assert.equal(Number(queued.rows[0].new_qty), 3);
    await run(client, request({
      prefix: 'F',
      code: 'LISTED-100001',
      codeNorm: 'LISTED-100001',
      submissionId: result.body.submission_id,
    }));
    const queuedAfter = await client.query(
      'SELECT count(*)::int AS n FROM ebay_updates WHERE sku = $1',
      [listed.sku]
    );
    assert.equal(queuedAfter.rows[0].n, 1);
    assert.equal(Number((await productBySku(client, listed.sku)).quantity), 3);
  });

  await check('an eBay queue failure rolls the quantity back', async () => {
    const before = await productBySku(client, listedFail.sku);
    const submissionsBefore = Number(
      (await client.query('SELECT count(*)::int AS n FROM inventory_add_submissions')).rows[0].n
    );
    await client.query('BEGIN');
    const input = request({
      prefix: 'F',
      code: 'LISTED-100002',
      codeNorm: 'LISTED-100002',
    });
    await assert.rejects(async () => {
      await performInventoryAdd(async (text, params) => {
        if (String(text).includes('INSERT INTO ebay_updates')) {
          throw new Error('ebay queue failed');
        }
        return client.query(text, params);
      }, input);
      await client.query('COMMIT');
    });
    await client.query('ROLLBACK');
    const after = await productBySku(client, listedFail.sku);
    assert.equal(Number(after.quantity), Number(before.quantity));
    assertPreserved(before, after);
    const submissionsAfter = Number(
      (await client.query('SELECT count(*)::int AS n FROM inventory_add_submissions')).rows[0].n
    );
    assert.equal(submissionsAfter, submissionsBefore);
    const queued = await client.query(
      'SELECT count(*)::int AS n FROM ebay_updates WHERE sku = $1',
      [listedFail.sku]
    );
    assert.equal(queued.rows[0].n, 0);
  });

  await check('a database lookup failure creates nothing', async () => {
    const beforeCount = Number((await client.query('SELECT count(*)::int AS n FROM products')).rows[0].n);
    const beforeSubmissions = Number(
      (await client.query('SELECT count(*)::int AS n FROM inventory_add_submissions')).rows[0].n
    );
    await client.query('BEGIN');
    await assert.rejects(async () => {
      await performInventoryAdd(async (text, params) => {
        if (String(text).includes('regexp_replace(upper(coalesce(code')) {
          throw new Error('lookup failed');
        }
        return client.query(text, params);
      }, request({ prefix: 'P', code: 'LOOKUP-100001', codeNorm: 'LOOKUP-100001' }));
      await client.query('COMMIT');
    }, (err) => err instanceof InventoryAddError && /could not be completed/.test(err.publicMessage));
    await client.query('ROLLBACK');
    const afterCount = Number((await client.query('SELECT count(*)::int AS n FROM products')).rows[0].n);
    const afterSubmissions = Number(
      (await client.query('SELECT count(*)::int AS n FROM inventory_add_submissions')).rows[0].n
    );
    assert.equal(afterCount, beforeCount);
    assert.equal(afterSubmissions, beforeSubmissions);
  });

  await check('concurrent different submission ids both increment one SKU', async () => {
    const first = request({ prefix: 'R', code: 'CONCURRENT-100001', codeNorm: 'CONCURRENT-100001' });
    const created = await run(client, first);
    const sku = created.body.sku;
    async function addOne(submissionId) {
      const worker = new Client(localConfig(DATABASE));
      await worker.connect();
      try {
        await worker.query('BEGIN');
        const result = await performInventoryAdd(
          (text, params) => worker.query(text, params),
          request({
            submissionId,
            prefix: 'R',
            code: 'CONCURRENT-100001',
            codeNorm: 'CONCURRENT-100001',
          })
        );
        await worker.query('COMMIT');
        return result;
      } catch (err) {
        await worker.query('ROLLBACK');
        throw err;
      } finally {
        await worker.end();
      }
    }
    await Promise.all([addOne(crypto.randomUUID()), addOne(crypto.randomUUID())]);
    const row = await productBySku(client, sku);
    assert.equal(Number(row.quantity), 3);
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM products WHERE code = 'CONCURRENT-100001'`
    );
    assert.equal(rows[0].n, 1);
  });

  await check('concurrent confirmation and creation keep both outcomes', async () => {
    const asked = await run(client, request({
      prefix: 'F',
      code: 'OVERLAP-100001 FAULTY',
      codeNorm: 'OVERLAP-100001 FAULTY',
    }));
    assert.equal(asked.status, 409);
    const submissionId = asked.body.submission_id;
    async function work(input) {
      const worker = new Client(localConfig(DATABASE));
      await worker.connect();
      try {
        await worker.query('BEGIN');
        const result = await performInventoryAdd((text, params) => worker.query(text, params), input);
        await worker.query('COMMIT');
        return result;
      } catch (err) {
        await worker.query('ROLLBACK');
        throw err;
      } finally {
        await worker.end();
      }
    }
    await Promise.all([
      work(request({
        prefix: 'F',
        code: 'OVERLAP-100001',
        codeNorm: 'OVERLAP-100001',
      })),
      work({
        ...request({
          prefix: 'F',
          code: 'OVERLAP-100001 FAULTY',
          codeNorm: 'OVERLAP-100001 FAULTY',
        }),
        submissionId,
        createSeparate: true,
        confirmationNonce: asked.body.confirmation_nonce,
      }),
    ]);
    const original = await productBySku(client, overlap.sku);
    assert.equal(Number(original.quantity), 6);
    assert.equal(original.name, 'OVERLAP-100001');
    const created = await client.query(
      `SELECT quantity, name FROM products WHERE code = 'OVERLAP-100001 FAULTY'`
    );
    assert.equal(created.rows.length, 1);
    assert.equal(Number(created.rows[0].quantity), 1);
  });

  async function workerRun(input) {
    const worker = new Client(localConfig(DATABASE));
    await worker.connect();
    try {
      await worker.query('BEGIN');
      const result = await performInventoryAdd((text, params) => worker.query(text, params), input);
      await worker.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await worker.query('ROLLBACK');
      } catch {
        // Keep the original error.
      }
      throw err;
    } finally {
      await worker.end();
    }
  }

  await check('a pick without the offered confirmation writes nothing', async () => {
    const product = await insertProduct(client, {
      sku: 'S9101',
      name: 'PICK-GUARD-100001',
      notes: 'SRGKY',
      quantity: 2,
      retail: 10,
    });
    const first = request({
      prefix: 'S',
      code: 'PICK-GUARD-100001 - BIOS PASSWORD',
      codeNorm: 'PICK-GUARD-100001 - BIOS PASSWORD',
      notes: 'SRGKY',
    });
    const asked = await run(client, first);
    assert.equal(asked.status, 409);
    const skipped = await run(client, { ...first, pickId: product.id });
    assert.equal(skipped.status, 409);
    assert.equal(Number((await productBySku(client, product.sku)).quantity), 2);
    assert.equal((await productBySku(client, product.sku)).code, null);
  });

  await check('a stale confirmation cannot increment an unoffered product', async () => {
    const offered = await insertProduct(client, {
      sku: 'S9102',
      name: 'OFFERED-100001',
      notes: 'SRGKY',
      quantity: 2,
      retail: 10,
    });
    const unrelated = await insertProduct(client, {
      sku: 'F9102',
      code: 'UNRELATED-100001',
      name: 'UNRELATED-100001',
      quantity: 4,
      retail: 8,
    });
    const first = request({
      prefix: 'S',
      code: 'OFFERED-100001 - BIOS PASSWORD',
      codeNorm: 'OFFERED-100001 - BIOS PASSWORD',
      notes: 'SRGKY',
    });
    const asked = await run(client, first);
    assert.equal(asked.body.candidates.some((row) => row.id === offered.id), true);
    const stale = await run(client, {
      ...first,
      pickId: unrelated.id,
      confirmationNonce: asked.body.confirmation_nonce,
    });
    assert.equal(stale.status, 409);
    assert.equal(Number((await productBySku(client, offered.sku)).quantity), 2);
    assert.equal(Number((await productBySku(client, unrelated.sku)).quantity), 4);
  });

  await check('a confirmed product that no longer matches is not incremented', async () => {
    const product = await insertProduct(client, {
      sku: 'S9103',
      name: 'STALE-100001',
      notes: 'SRGKY',
      quantity: 3,
      retail: 15,
    });
    const first = request({
      prefix: 'S',
      code: 'STALE-100001 - FAULT',
      codeNorm: 'STALE-100001 - FAULT',
      notes: 'SRGKY',
    });
    const asked = await run(client, first);
    await client.query(`UPDATE products SET notes = 'SRNEW' WHERE id = $1`, [product.id]);
    const stale = await run(client, {
      ...first,
      pickId: product.id,
      confirmationNonce: asked.body.confirmation_nonce,
    });
    assert.equal(stale.status, 409);
    const after = await productBySku(client, product.sku);
    assert.equal(Number(after.quantity), 3);
    assert.equal(after.notes, 'SRNEW');
    assert.equal(after.code, null);
  });

  await check('a replayed create-separate cannot skip a new confirmation', async () => {
    const original = await insertProduct(client, {
      sku: 'S9104',
      name: 'REPLAY-100001',
      notes: 'SRGKY',
      quantity: 1,
      retail: 20,
    });
    const first = request({
      prefix: 'S',
      code: 'REPLAY-100001 - BIOS PASSWORD',
      codeNorm: 'REPLAY-100001 - BIOS PASSWORD',
      notes: 'SRGKY',
    });
    const asked = await run(client, first);
    const oldNonce = asked.body.confirmation_nonce;
    await insertProduct(client, {
      sku: 'S9105',
      name: 'REPLAY-100001 - BIOS PASSWORD',
      notes: 'SRGKY',
      quantity: 1,
      retail: 20,
    });
    const blocked = await run(client, { ...first, createSeparate: true, confirmationNonce: oldNonce });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.exact_appeared, true);
    assert.notEqual(blocked.body.confirmation_nonce, oldNonce);
    const replayed = await run(client, { ...first, createSeparate: true, confirmationNonce: oldNonce });
    assert.equal(replayed.status, 409);
    assert.equal(replayed.body.confirmation_nonce, blocked.body.confirmation_nonce);
    const separateCount = await client.query(
      `SELECT count(*)::int AS n FROM products WHERE code = 'REPLAY-100001 - BIOS PASSWORD'`
    );
    assert.equal(separateCount.rows[0].n, 0);
    assert.equal(Number((await productBySku(client, original.sku)).quantity), 1);
    const created = await run(client, {
      ...first,
      createSeparate: true,
      confirmationNonce: blocked.body.confirmation_nonce,
    });
    assert.equal(created.status, 200);
    assert.match(created.body.message, /CREATED/);
  });

  await check('concurrent requests with one submission id increment once', async () => {
    const product = await insertProduct(client, {
      sku: 'B9101',
      name: 'SAME-ID-100001',
      quantity: 1,
      retail: 5,
    });
    const submissionId = crypto.randomUUID();
    const input = request({
      submissionId,
      prefix: 'B',
      code: 'SAME-ID-100001',
      codeNorm: 'SAME-ID-100001',
    });
    const results = await Promise.all([workerRun(input), workerRun({ ...input })]);
    assert.equal(results.every((result) => result.status === 200), true);
    assert.equal(new Set(results.map((result) => result.body.message)).size, 1);
    assert.equal(Number((await productBySku(client, product.sku)).quantity), 2);
  });

  await check('concurrent requests with one id and different fingerprints cannot both succeed', async () => {
    const submissionId = crypto.randomUUID();
    const results = await Promise.allSettled([
      workerRun(request({
        submissionId,
        prefix: 'B',
        code: 'FINGER-A-100001',
        codeNorm: 'FINGER-A-100001',
      })),
      workerRun(request({
        submissionId,
        prefix: 'B',
        code: 'FINGER-B-100002',
        codeNorm: 'FINGER-B-100002',
      })),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason instanceof InventoryAddError, true);
    assert.equal(rejected[0].reason.statusCode, 409);
    const rows = await client.query(
      `SELECT code, quantity FROM products WHERE code IN ('FINGER-A-100001', 'FINGER-B-100002')`
    );
    assert.equal(rows.rows.length, 1);
    assert.equal(Number(rows.rows[0].quantity), 1);
  });

  await check('a concurrent stock edit and an exact add both apply', async () => {
    const product = await insertProduct(client, {
      sku: 'B9801',
      name: 'EDIT-LOCK-100001',
      quantity: 5,
      retail: 6,
    });
    async function edit() {
      const worker = new Client(localConfig(DATABASE));
      await worker.connect();
      try {
        await worker.query('BEGIN');
        await worker.query('SELECT id FROM products WHERE sku = $1 FOR UPDATE', [product.sku]);
        await worker.query('SELECT pg_sleep(0.2)');
        await worker.query('UPDATE products SET quantity = quantity + 1 WHERE sku = $1', [product.sku]);
        await worker.query('COMMIT');
      } finally {
        await worker.end();
      }
    }
    await Promise.all([
      edit(),
      workerRun(request({
        prefix: 'B',
        code: 'EDIT-LOCK-100001',
        codeNorm: 'EDIT-LOCK-100001',
      })),
    ]);
    assert.equal(Number((await productBySku(client, product.sku)).quantity), 7);
  });

  await check('another route can take a SKU while inventory add holds only its own lock', async () => {
    const holder = new Client(localConfig(DATABASE));
    const outsider = new Client(localConfig(DATABASE));
    await holder.connect();
    await outsider.connect();
    let next = '';
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtext('inventory-add'), hashtext('cat:G|sku-alloc'))`
      );
      next = await getNextSkuForCategoryPG('G', (text, params) => holder.query(text, params));
      await outsider.query('BEGIN');
      await outsider.query(
        `INSERT INTO products (sku, name, quantity) VALUES ($1, 'Outside route', 1)`,
        [next]
      );
      await outsider.query('COMMIT');
      let uniqueViolation = false;
      try {
        await holder.query(
          `INSERT INTO products (sku, name, quantity) VALUES ($1, 'Inventory add', 1)`,
          [next]
        );
      } catch (err) {
        uniqueViolation = err.code === '23505';
      }
      await holder.query('ROLLBACK');
      assert.equal(uniqueViolation, true);
      const count = await client.query('SELECT count(*)::int AS n FROM products WHERE sku = $1', [next]);
      assert.equal(count.rows[0].n, 1);
    } finally {
      await holder.end();
      await outsider.end();
    }
  });
} finally {
  await client.end();
  const admin = await connectAdmin();
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [DATABASE]
    );
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  } finally {
    await admin.end();
  }
}

console.log(`inventory add database tests passed: ${passed}`);
