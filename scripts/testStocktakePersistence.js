import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stocktakeAuthFailure } from '../src/stocktakeAuth.js';
import { confirmStocktake, verifyStoredBackup } from '../src/stocktakeConfirm.js';
import { snapshotOf, massZeroAssessment, massZeroPhraseAccepted } from '../src/stocktakePlan.js';
import {
  INSERT_PREVIEW_SQL,
  LOCK_PRODUCTS_FOR_RECONCILIATION_SQL,
} from '../src/stocktakeSchema.js';

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed += 1;
    console.log('ok', name);
  });
}

function product(id, sku, quantity = 2) {
  return {
    id,
    sku,
    code: `PART-${id}`,
    name: `Name ${sku}`,
    notes: 'saved note',
    quantity,
    retail: 10,
    cost: 1,
    fees: 9,
    postage: 4.65,
    postage_group: 'small_parcel',
    on_ebay: 0,
    ebay_status: 'not_listed',
  };
}

function previewFor(products, changes, extra = {}) {
  const snapshots = {};
  for (const item of products) snapshots[item.id] = snapshotOf(item);
  return {
    id: '11111111-1111-4111-8111-111111111111',
    username: 'stock-user',
    filename: 'count.xlsx',
    workbook_checksum: 'abc123',
    created_at: new Date('2026-12-14T12:00:00.000Z'),
    expires_at: new Date(Date.now() + 60 * 60 * 1000),
    status: 'pending',
    plan: {
      errors: [],
      coverage: { low: false },
      changes,
    },
    snapshots,
    baseline: products,
    ...extra,
  };
}

function harness(preview, products, backup) {
  const state = {
    preview: { ...preview },
    products: products.map((item) => ({ ...item })),
    backup,
    attempted: [],
    committed: [],
    audits: 0,
    failAudit: false,
  };
  let held = false;
  const waiters = [];
  function acquire() {
    if (!held) {
      held = true;
      return Promise.resolve();
    }
    return new Promise((resolve) => waiters.push(resolve));
  }
  function release() {
    const next = waiters.shift();
    if (next) next();
    else held = false;
  }
  function client() {
    return {
      async query(text, params) {
        state.attempted.push(text);
        if (text.includes('FROM stocktake_previews') && text.includes('FOR UPDATE')) {
          return {
            rows: [{
              ...state.preview,
              expired: new Date(state.preview.expires_at).getTime() <= Date.now(),
            }],
          };
        }
        if (text === LOCK_PRODUCTS_FOR_RECONCILIATION_SQL) return { rows: [] };
        if (text.includes('FROM products')) return { rows: state.products.map((item) => ({ ...item })) };
        if (text.includes('FROM backup_files')) return { rows: state.backup ? [{ ...state.backup }] : [] };
        if (text.includes('current_database')) return { rows: [{ name: 'stock_app_development' }] };
        if (text.includes('INSERT INTO stocktake_reconciliations')) {
          if (state.failAudit) throw new Error('audit write failed');
          state.audits += 1;
          state.lastAudit = params;
          return { rows: [{ id: params[0], created_at: new Date('2026-12-14T13:00:00.000Z') }] };
        }
        if (text.includes('UPDATE stocktake_previews')) {
          if (state.preview.status !== 'pending') return { rows: [] };
          state.preview.status = 'applied';
          state.preview.reconciliation_id = params[1];
          return { rows: [{ id: state.preview.id }] };
        }
        if (text.includes('UPDATE products') || text.includes('INSERT INTO products') || text.includes('ebay_updates')) {
          return { rows: [{ id: 1 }] };
        }
        return { rows: [] };
      },
    };
  }
  async function transaction(fn) {
    await acquire();
    const started = state.attempted.length;
    const status = state.preview.status;
    const audits = state.audits;
    try {
      const result = await fn(client());
      state.committed.push(...state.attempted.slice(started));
      return result;
    } catch (error) {
      state.preview.status = status;
      state.preview.reconciliation_id = null;
      state.audits = audits;
      state.rolledBack = true;
      throw error;
    } finally {
      release();
    }
  }
  return { state, transaction };
}

function backupAfter(preview) {
  return {
    id: 15,
    filename: 'stock-app-backup.zip',
    created_at: new Date(preview.created_at.getTime() + 1000),
    size_bytes: 1200,
  };
}

const savedUser = process.env.BASIC_USER;
const savedPass = process.env.BASIC_PASS;

await check('stocktake routes fail closed when authentication is not configured', async () => {
  try {
    delete process.env.BASIC_USER;
    delete process.env.BASIC_PASS;
    const failure = stocktakeAuthFailure({ authenticatedBasicUser: 'stock-user' });
    assert.equal(failure.statusCode, 503);
    process.env.BASIC_USER = 'stock-user';
    process.env.BASIC_PASS = ' ';
    assert.equal(stocktakeAuthFailure({ authenticatedBasicUser: 'stock-user' }).statusCode, 503);
    process.env.BASIC_PASS = 'secret';
    assert.equal(stocktakeAuthFailure({}).statusCode, 401);
    assert.equal(stocktakeAuthFailure({ authenticatedBasicUser: 'stock-user' }), null);
  } finally {
    if (savedUser === undefined) delete process.env.BASIC_USER;
    else process.env.BASIC_USER = savedUser;
    if (savedPass === undefined) delete process.env.BASIC_PASS;
    else process.env.BASIC_PASS = savedPass;
  }
  const index = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(index, /PUBLIC_PATHS\.has\(req\.path\)/);
  assert.match(index, /authentication is not configured/);
  assert.doesNotMatch(index, /if \(!USER \|\| !PASS\) return next\(\)/);
  const routes = fs.readFileSync(new URL('../src/stocktakeRoutes.js', import.meta.url), 'utf8');
  assert.match(routes, /requireUser\(req, res\)/);
  assert.doesNotMatch(routes, /body\.username/);
});

await check('preview storage keeps a checksum and not the workbook', async () => {
  assert.match(INSERT_PREVIEW_SQL, /NOW\(\) \+ INTERVAL '2 hours'/);
  assert.doesNotMatch(INSERT_PREVIEW_SQL, /file_data|bytea|workbook_bytes/i);
  assert.equal(LOCK_PRODUCTS_FOR_RECONCILIATION_SQL, 'LOCK TABLE products IN SHARE ROW EXCLUSIVE MODE');
  const migration = fs.readFileSync(new URL('../scripts/migrateStocktakeReconciliation.js', import.meta.url), 'utf8');
  assert.match(migration, /Never imported by application startup/);
  assert.doesNotMatch(migration, /UPDATE\s+products|DELETE\s+FROM\s+products|INSERT\s+INTO\s+products/i);
  const index = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.doesNotMatch(index, /migrateStocktakeReconciliation/);
});

await check('mass-zero confirmation follows the selected count and percentage', async () => {
  const hundred = Array.from({ length: 100 }, (_, index) => product(index + 1, `A${String(index + 1).padStart(4, '0')}`, 2));
  const ten = hundred.slice(0, 10).map((item) => ({
    id: `zero:${item.sku}`,
    sku: item.sku,
    kind: 'zero',
    included: true,
    before: { quantity: item.quantity },
    after: { quantity: 0, ebay_status: 'not_listed', on_ebay: 0 },
  }));
  const percentage = massZeroAssessment(hundred, { changes: ten }, {});
  assert.equal(percentage.required, true);
  assert.equal(percentage.count, 10);
  assert.equal(percentage.units, 20);
  assert.equal(percentage.retailValue, 200);
  assert.equal(percentage.phrase, 'ZERO 10 PRODUCTS');
  const excluded = { [ten[0].id]: false };
  const reduced = massZeroAssessment(hundred, { changes: ten }, excluded);
  assert.equal(reduced.required, false);
  assert.equal(reduced.count, 9);

  const many = Array.from({ length: 501 }, (_, index) => product(index + 1, `B${String(index + 1).padStart(4, '0')}`, 3));
  const fifty = many.slice(0, 50).map((item) => ({
    id: `zero:${item.sku}`,
    sku: item.sku,
    kind: 'zero',
    included: true,
    before: { quantity: 3 },
    after: { quantity: 0 },
  }));
  const absolute = massZeroAssessment(many, { changes: fifty }, {});
  assert.equal(absolute.count, 50);
  assert.ok(absolute.ratio < 0.1);
  assert.equal(absolute.required, true);
  assert.equal(absolute.units, 150);
  assert.equal(massZeroPhraseAccepted(absolute, 'ZERO 50 PRODUCTS'), true);
  assert.equal(massZeroPhraseAccepted(absolute, 'zero 50 products'), false);
});

await check('rejects an unknown change, an expired preview, and a second confirmation', async () => {
  const item = product(1, 'A0001');
  const changes = [
    { id: 'name:A0001', sku: 'A0001', kind: 'name', included: true, before: item.name, after: 'Renamed' },
    { id: 'notes:A0001', sku: 'A0001', kind: 'notes', included: true, before: item.notes, after: null },
  ];
  const preview = previewFor([item], changes);
  const { state, transaction } = harness(preview, [item], backupAfter(preview));
  const input = {
    previewId: preview.id,
    username: preview.username,
    included: { 'notes:A0001': false },
    acknowledgeLowCoverage: false,
    massZeroConfirmation: '',
    backupId: 15,
  };
  await assert.rejects(
    () => transaction((client) => confirmStocktake(client, { ...input, included: { 'made-up:A0001': true } })),
    /not proposed/
  );
  assert.equal(state.attempted.some((text) => text.includes('UPDATE products')), false);

  state.preview.expires_at = new Date(Date.now() - 1000);
  await assert.rejects(
    () => transaction((client) => confirmStocktake(client, input)),
    /expired/
  );
  state.preview.expires_at = preview.expires_at;

  const saved = await transaction((client) => confirmStocktake(client, input));
  const applied = JSON.parse(state.lastAudit[5]);
  const excluded = JSON.parse(state.lastAudit[6]);
  assert.equal(state.lastAudit[1], 'count.xlsx');
  assert.equal(state.lastAudit[2], 'abc123');
  assert.equal(state.lastAudit[3], 'stock-user');
  assert.equal(applied.some((change) => change.kind === 'name'), true);
  assert.equal(applied.some((change) => change.kind === 'notes'), false);
  assert.equal(excluded.some((change) => change.id === 'notes:A0001'), true);
  assert.equal(saved.audit.backup_id, 15);
  assert.equal(saved.audit.database_name, 'stock_app_development');
  await assert.rejects(
    () => transaction((client) => confirmStocktake(client, input)),
    /already been applied/
  );
  assert.equal(state.audits, 1);
});

await check('an audit write failure rolls the reconciliation back', async () => {
  const item = product(1, 'A0001');
  const preview = previewFor([item], [
    { id: 'name:A0001', sku: 'A0001', kind: 'name', included: true, before: item.name, after: 'Renamed' },
  ]);
  const { state, transaction } = harness(preview, [item], backupAfter(preview));
  state.failAudit = true;
  await assert.rejects(() => transaction((client) => confirmStocktake(client, {
    previewId: preview.id,
    username: preview.username,
    included: {},
    backupId: 15,
  })));
  assert.equal(state.rolledBack, true);
  assert.equal(state.committed.length, 0);
  assert.equal(state.audits, 0);
  assert.equal(state.preview.status, 'pending');
  assert.equal(state.attempted.some((text) => text.includes('UPDATE products')), true);
  assert.equal(state.attempted.some((text) => text.includes('INSERT INTO stocktake_reconciliations')), true);
});

await check('backup verification requires a stored backup created after the preview', async () => {
  const item = product(1, 'A0001');
  const preview = previewFor([item], []);
  await assert.rejects(() => verifyStoredBackup({
    async query() { return { rows: [] }; },
  }, 15, preview.created_at), /No stored backup/);
  await assert.rejects(() => verifyStoredBackup({
    async query() { return { rows: [{ id: 15, filename: 'empty.zip', created_at: backupAfter(preview).created_at, size_bytes: 0 }] }; },
  }, 15, preview.created_at), /empty/);
  await assert.rejects(() => verifyStoredBackup({
    async query() {
      return { rows: [{ id: 15, filename: 'old.zip', created_at: new Date(preview.created_at.getTime() - 1000), size_bytes: 10 }] };
    },
  }, 15, preview.created_at), /before this preview/);
  const { state, transaction } = harness(preview, [item], null);
  await assert.rejects(() => transaction((client) => confirmStocktake(client, {
    previewId: preview.id,
    username: preview.username,
    included: {},
    backupId: 15,
  })), /No stored backup/);
  assert.equal(state.attempted.some((text) => text === LOCK_PRODUCTS_FOR_RECONCILIATION_SQL), false);
});

await check('a new in-scope product or a changed snapshot aborts before the audit', async () => {
  const item = product(1, 'A0001');
  const preview = previewFor([item], [
    { id: 'name:A0001', sku: 'A0001', kind: 'name', included: true, before: item.name, after: 'Renamed' },
  ]);
  const extra = product(2, 'A0002', 4);
  const { state, transaction } = harness(preview, [item, extra], backupAfter(preview));
  await assert.rejects(() => transaction((client) => confirmStocktake(client, {
    previewId: preview.id,
    username: preview.username,
    included: {},
    backupId: 15,
  })), /changed after the preview/);
  assert.equal(state.audits, 0);
  assert.equal(state.preview.status, 'pending');

  const changed = harness(preview, [{ ...item, on_ebay: 1, code: 'OTHER' }], backupAfter(preview));
  await assert.rejects(() => changed.transaction((client) => confirmStocktake(client, {
    previewId: preview.id,
    username: preview.username,
    included: {},
    backupId: 15,
  })), /changed after the preview/);
  assert.equal(changed.state.audits, 0);
  const snap = snapshotOf(item);
  assert.equal(snap.on_ebay, 0);
  assert.equal(snap.code, 'PART-1');
});

await check('overlapping confirmations cannot both commit', async () => {
  const item = product(1, 'A0001');
  const preview = previewFor([item], [
    { id: 'name:A0001', sku: 'A0001', kind: 'name', included: true, before: item.name, after: 'Renamed' },
  ]);
  const { state, transaction } = harness(preview, [item], backupAfter(preview));
  const input = {
    previewId: preview.id,
    username: preview.username,
    included: {},
    backupId: 15,
  };
  const results = await Promise.allSettled([
    transaction((client) => confirmStocktake(client, input)),
    transaction((client) => confirmStocktake(client, input)),
  ]);
  const fulfilled = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /already been applied/);
  assert.equal(state.audits, 1);
  assert.equal(state.preview.status, 'applied');
});

console.log(`${passed} persistence tests passed`);
