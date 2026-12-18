import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INSERT_PENDING_EBAY_UPDATE_SQL,
  UPDATE_PENDING_EBAY_UPDATE_SQL,
  applyPendingConsolidation,
  planEbayQuantityUpdate,
  parseEbayUpdateQuantity,
  productIsAlreadyListed,
  recordListedQuantityIncreasePG,
} from '../src/ebayQuantityUpdates.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const indexSrc = read('src/index.js');
const helperSrc = read('src/ebayQuantityUpdates.js');
const pgProductsSrc = read('src/pgProducts.js');
const ebayPageSrc = read('public/report-ebay-updates.html');

const addSmartHandler =
  indexSrc
    .split("app.post('/api/products/add-smart'")[1]
    .split("app.get('/api/ebay-updates'")[0] +
  '\n' +
  read('src/inventoryAddService.js');
const putHandler = indexSrc
  .split("app.put('/api/products/:id'")[1]
  .split("app.patch('/api/products/:id/ebay'")[0];
const stockInHandler = indexSrc
  .split("app.post('/api/stock/in'")[1]
  .split("app.post('/api/stock/out'")[0];
const stockOutHandler = indexSrc
  .split("app.post('/api/stock/out'")[1]
  .split("app.post('/api/stock/take'")[0];
const stockTakeHandler = indexSrc
  .split("app.post('/api/stock/take'")[1]
  .split("app.post('/api/customers'")[0];
const ebayListHandler = indexSrc
  .split("app.get('/api/ebay-updates'")[1]
  .split("app.put('/api/ebay-updates/:id'")[0];
const ebayDoneHandler = indexSrc
  .split("app.put('/api/ebay-updates/:id'")[1]
  .split("app.put('/api/ebay-updates/:id/relist'")[0];

function listedProduct(overrides = {}) {
  return { id: 1, sku: 'D0126', code: 'PN1', on_ebay: 1, quantity: 12, ...overrides };
}

function fakeEbayStore(seed = []) {
  const rows = seed.map((row) => ({ ...row }));
  let nextId = rows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;
  return {
    rows,
    async query(sql, params) {
      const text = String(sql);
      if (text.includes('GREATEST')) {
        const incomingNewQty = params[0];
        const sku = params[1];
        const pending = rows
          .filter((row) => row.sku === sku && row.done !== true)
          .sort((a, b) => Number(a.id) - Number(b.id));
        if (!pending[0]) return { rows: [] };
        const next = applyPendingConsolidation(pending[0], incomingNewQty);
        pending[0].new_qty = next.new_qty;
        pending[0].delta = next.delta;
        return { rows: [pending[0]] };
      }
      if (text.includes('INSERT INTO ebay_updates')) {
        const row = {
          id: nextId,
          sku: params[0],
          code: params[1],
          delta: params[2],
          old_qty: params[3],
          new_qty: params[4],
          note: params[5],
          done: false,
        };
        nextId += 1;
        rows.push(row);
        return { rows: [row] };
      }
      throw new Error('unexpected query');
    },
  };
}

console.log('--- already listed rule ---');
assert.equal(productIsAlreadyListed({ on_ebay: 1 }), true);
assert.equal(productIsAlreadyListed({ on_ebay: '1' }), true);
assert.equal(productIsAlreadyListed({ on_ebay: 0, ebay_status: 'listed' }), false);
assert.equal(productIsAlreadyListed({ on_ebay: 0 }), false);
assert.equal(productIsAlreadyListed({ ebay_status: 'listed' }), false);
assert.equal(productIsAlreadyListed(null), false);

console.log('--- plan: 0 → positive ---');
assert.deepEqual(
  planEbayQuantityUpdate({ oldQty: 0, newQty: 1, listed: true }),
  { action: 'none', reason: 'zero_to_positive' }
);

console.log('--- plan: listed -1 → 1 ---');
assert.deepEqual(
  planEbayQuantityUpdate({ oldQty: -1, newQty: 1, listed: true }),
  { action: 'none', reason: 'non_positive_previous' }
);

console.log('--- plan: listed null/invalid previous ---');
assert.equal(parseEbayUpdateQuantity(null), null);
assert.equal(parseEbayUpdateQuantity(undefined), null);
assert.equal(parseEbayUpdateQuantity(NaN), null);
assert.equal(parseEbayUpdateQuantity(Infinity), null);
assert.equal(parseEbayUpdateQuantity(-Infinity), null);
assert.equal(parseEbayUpdateQuantity(1.5), null);
assert.equal(planEbayQuantityUpdate({ oldQty: null, newQty: 1, listed: true }).reason, 'invalid_quantity');
assert.equal(planEbayQuantityUpdate({ oldQty: 'qty', newQty: 2, listed: true }).reason, 'invalid_quantity');
assert.equal(planEbayQuantityUpdate({ oldQty: NaN, newQty: 2, listed: true }).reason, 'invalid_quantity');
assert.equal(planEbayQuantityUpdate({ oldQty: Infinity, newQty: 2, listed: true }).reason, 'invalid_quantity');
assert.equal(planEbayQuantityUpdate({ oldQty: 1, newQty: Infinity, listed: true }).reason, 'invalid_quantity');

console.log('--- plan: listed 1 → 2 ---');
assert.deepEqual(
  planEbayQuantityUpdate({ oldQty: 1, newQty: 2, listed: true }),
  { action: 'record', oldQty: 1, newQty: 2, delta: 1 }
);

console.log('--- plan: unlisted increase ---');
assert.deepEqual(
  planEbayQuantityUpdate({ oldQty: 5, newQty: 6, listed: false }),
  { action: 'none', reason: 'not_listed' }
);

console.log('--- plan: listed increase ---');
assert.deepEqual(
  planEbayQuantityUpdate({ oldQty: 12, newQty: 13, listed: true }),
  { action: 'record', oldQty: 12, newQty: 13, delta: 1 }
);

console.log('--- plan: unchanged and decrease ---');
assert.equal(planEbayQuantityUpdate({ oldQty: 12, newQty: 12, listed: true }).action, 'none');
assert.equal(planEbayQuantityUpdate({ oldQty: 12, newQty: 11, listed: true }).reason, 'decrease');

console.log('--- consolidation preserves original start and latest total ---');
assert.deepEqual(applyPendingConsolidation({ old_qty: 12, new_qty: 13 }, 14), {
  old_qty: 12,
  new_qty: 14,
  delta: 2,
});
assert.deepEqual(
  applyPendingConsolidation({ old_qty: 12, new_qty: 14 }, 13),
  { old_qty: 12, new_qty: 14, delta: 2 },
  'a stale smaller total must not overwrite the latest total'
);

console.log('--- record helper: listed 12 → 13 ---');
{
  const store = fakeEbayStore();
  const result = await recordListedQuantityIncreasePG(
    {
      sku: 'D0126',
      code: 'PN1',
      oldQty: 12,
      newQty: 13,
      listed: true,
      note: 'Stock IN via scanner',
    },
    store.query.bind(store)
  );
  assert.equal(result.action, 'inserted');
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0].old_qty, 12);
  assert.equal(store.rows[0].new_qty, 13);
  assert.equal(store.rows[0].delta, 1);
  assert.equal(store.rows[0].done, false);
}

console.log('--- record helper: listed 12 → 13 → 14 consolidates ---');
{
  const store = fakeEbayStore();
  await recordListedQuantityIncreasePG(
    { sku: 'D0126', code: 'PN1', oldQty: 12, newQty: 13, listed: true },
    store.query.bind(store)
  );
  const second = await recordListedQuantityIncreasePG(
    { sku: 'D0126', code: 'PN1', oldQty: 13, newQty: 14, listed: true },
    store.query.bind(store)
  );
  assert.equal(second.action, 'updated');
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0].old_qty, 12);
  assert.equal(store.rows[0].new_qty, 14);
  assert.equal(store.rows[0].delta, 2);
}

console.log('--- completed row stays put; later increase is a new pending ---');
{
  const store = fakeEbayStore([
    {
      id: 8,
      sku: 'D0126',
      code: 'PN1',
      delta: 1,
      old_qty: 12,
      new_qty: 13,
      done: true,
    },
  ]);
  const result = await recordListedQuantityIncreasePG(
    { sku: 'D0126', code: 'PN1', oldQty: 13, newQty: 14, listed: true },
    store.query.bind(store)
  );
  assert.equal(result.action, 'inserted');
  assert.equal(store.rows.length, 2);
  assert.equal(store.rows[0].done, true);
  assert.equal(store.rows[0].old_qty, 12);
  assert.equal(store.rows[0].new_qty, 13);
  assert.equal(store.rows[1].done, false);
  assert.equal(store.rows[1].old_qty, 13);
  assert.equal(store.rows[1].new_qty, 14);
}

console.log('--- 0 → 1 and unlisted 5 → 6 write nothing ---');
{
  const store = fakeEbayStore();
  const zero = await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: 0, newQty: 1, listed: true },
    store.query.bind(store)
  );
  const unlisted = await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: 5, newQty: 6, listed: false },
    store.query.bind(store)
  );
  assert.equal(zero.action, 'none');
  assert.equal(zero.reason, 'zero_to_positive');
  assert.equal(unlisted.action, 'none');
  assert.equal(store.rows.length, 0);
}

console.log('--- listed -1 → 1 and invalid previous write nothing ---');
{
  const store = fakeEbayStore();
  const negative = await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: -1, newQty: 1, listed: true },
    store.query.bind(store)
  );
  const invalid = await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: null, newQty: 2, listed: true },
    store.query.bind(store)
  );
  assert.equal(negative.action, 'none');
  assert.equal(negative.reason, 'non_positive_previous');
  assert.equal(invalid.action, 'none');
  assert.equal(invalid.reason, 'invalid_quantity');
  assert.equal(store.rows.length, 0);
}

console.log('--- listed 1 → 2 writes one pending update ---');
{
  const store = fakeEbayStore();
  const result = await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: 1, newQty: 2, listed: true },
    store.query.bind(store)
  );
  assert.equal(result.action, 'inserted');
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0].old_qty, 1);
  assert.equal(store.rows[0].new_qty, 2);
}

console.log('--- unchanged and decrease write nothing ---');
{
  const store = fakeEbayStore();
  await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: 12, newQty: 12, listed: true },
    store.query.bind(store)
  );
  await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: 12, newQty: 10, listed: true },
    store.query.bind(store)
  );
  assert.equal(store.rows.length, 0);
}

console.log('--- two products stay separate ---');
{
  const store = fakeEbayStore();
  await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: 12, newQty: 13, listed: true },
    store.query.bind(store)
  );
  await recordListedQuantityIncreasePG(
    { sku: 'D0127', oldQty: 4, newQty: 5, listed: true },
    store.query.bind(store)
  );
  assert.equal(store.rows.length, 2);
  assert.equal(store.rows[0].sku, 'D0126');
  assert.equal(store.rows[1].sku, 'D0127');
}

console.log('--- concurrent/repeated increases keep the larger total ---');
{
  const store = fakeEbayStore();
  await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: 12, newQty: 14, listed: true },
    store.query.bind(store)
  );
  const stale = await recordListedQuantityIncreasePG(
    { sku: 'D0126', oldQty: 12, newQty: 13, listed: true },
    store.query.bind(store)
  );
  assert.equal(stale.action, 'updated');
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0].old_qty, 12);
  assert.equal(store.rows[0].new_qty, 14);
}

console.log('--- SQL contracts ---');
assert.match(UPDATE_PENDING_EBAY_UPDATE_SQL, /WITH pending AS/);
assert.match(UPDATE_PENDING_EBAY_UPDATE_SQL, /GREATEST\(new_qty, \$1::integer\)/);
assert.match(UPDATE_PENDING_EBAY_UPDATE_SQL, /COALESCE\(done, false\) = false/);
assert.match(UPDATE_PENDING_EBAY_UPDATE_SQL, /FOR UPDATE/);
assert.match(UPDATE_PENDING_EBAY_UPDATE_SQL, /ORDER BY created_at ASC, id ASC/);
assert.match(UPDATE_PENDING_EBAY_UPDATE_SQL, /WHERE id = \(SELECT id FROM pending\)/);
assert.match(INSERT_PENDING_EBAY_UPDATE_SQL, /INSERT INTO ebay_updates/);
assert.equal(helperSrc.includes('SET quantity'), false);
assert.equal(helperSrc.includes('UPDATE products'), false);
assert.equal(helperSrc.includes("dotenv/config"), false);
assert.equal(helperSrc.includes('done = true'), false);
assert.match(helperSrc, /if \(!\(previous > 0\)\)/);
assert.equal(helperSrc.includes('previous === 0 &&'), false);
assert.equal(helperSrc.includes('oldQty !== 0'), false);

console.log('--- caller wiring ---');
assert.match(addSmartHandler, /withTransaction/);
assert.match(addSmartHandler, /FOR UPDATE/);
assert.match(addSmartHandler, /recordListedQuantityIncreasePG/);
assert.match(addSmartHandler, /productIsAlreadyListed\(existing\)/);
assert.match(addSmartHandler, /setEbayStatus\(existing\.id, 'ready_to_list'(?:, exec)?\)/);
assert.equal(addSmartHandler.includes('logEbayUpdatePG'), false);
const createSeparateFn = read('src/inventoryAddService.js')
  .split('async function createSeparateProduct')[1]
  .split('function offeredCandidates')[0];
assert.equal(
  createSeparateFn.includes('recordListedQuantityIncreasePG'),
  false,
  'new product create does not write an eBay quantity update'
);
assert.match(stockInHandler, /recordListedQuantityIncreasePG/);
assert.match(stockInHandler, /FOR UPDATE/);
assert.match(stockInHandler, /productIsAlreadyListed\(locked\)/);
assert.match(stockTakeHandler, /recordListedQuantityIncreasePG/);
assert.equal(stockTakeHandler.includes('logEbayUpdatePG'), false);
assert.equal(stockOutHandler.includes('recordListedQuantityIncreasePG'), false);
assert.match(putHandler, /recordListedQuantityIncreasePG/);
assert.match(putHandler, /productIsAlreadyListed\(locked\)/);
assert.match(indexSrc, /adjustQtyPG\(retainedCProduct\.id/);
assert.match(indexSrc, /recordListedQuantityIncreasePG/);
assert.equal(indexSrc.includes('logEbayUpdatePG'), false);
assert.equal(indexSrc.includes('INSERT INTO ebay_updates'), false);
assert.equal(pgProductsSrc.includes('logEbayUpdatePG'), false);
assert.equal(pgProductsSrc.includes('INSERT INTO ebay_updates'), false);

console.log('--- ebay updates API errors stay static ---');
assert.match(ebayListHandler, /Failed to list eBay updates/);
assert.equal(ebayListHandler.includes('error: err.message'), false);
assert.match(ebayDoneHandler, /Failed to update eBay update/);
assert.equal(ebayDoneHandler.includes('error: err.message'), false);

console.log('--- UI still shows old → new and mark-done ---');
assert.match(ebayPageSrc, /\$\{oldQty\} → \$\{newQty\}/);
assert.match(ebayPageSrc, /\/api\/ebay-updates\/\$\{id\}/);
assert.match(ebayPageSrc, /Mark done/);
assert.match(ebayPageSrc, /\/report\/ebay-updates|eBay Updates/);

console.log('--- listed product fixture sanity ---');
assert.equal(productIsAlreadyListed(listedProduct()), true);

console.log('eBay quantity update tests passed');
