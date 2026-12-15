import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { SHEET_COLUMNS, columnIndex, parseStocktakeWorkbook } from '../src/stocktakeWorkbook.js';
import { buildStocktakePlan, selectChanges, snapshotOf } from '../src/stocktakePlan.js';
import { SNAPSHOT_FIELDS, applyStocktake, sameSnapshot, sameSnapshotFields } from '../src/stocktakeApply.js';

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log('ok', name);
    });
}

function product(overrides) {
  return {
    id: 1,
    sku: 'A0001',
    code: 'PART-1',
    name: 'Existing',
    notes: 'saved note',
    quantity: 2,
    retail: 10,
    cost: 1,
    fees: 9,
    postage: 4.65,
    postage_group: 'small_parcel',
    on_ebay: 1,
    ebay_status: 'listed',
    battery_health: 88,
    server_cpu_1: 'cpu',
    ...overrides,
  };
}

async function parsed(fill) {
  const workbook = new ExcelJS.Workbook();
  for (const [sheetName, columns] of Object.entries(SHEET_COLUMNS)) {
    const sheet = workbook.addWorksheet(sheetName);
    const headings = {
      sku: 'ITEM',
      name: 'Product',
      quantity: 'Quantity',
      ebay: 'eBay',
      notes: 'Notes',
      retail: 'Retail',
    };
    for (const [role, letter] of Object.entries(columns)) {
      sheet.getCell(1, columnIndex(letter)).value = headings[role];
    }
  }
  fill(workbook);
  return parseStocktakeWorkbook(Buffer.from(await workbook.xlsx.writeBuffer()));
}

function put(workbook, sheetName, rowNumber, values) {
  const sheet = workbook.getWorksheet(sheetName);
  const columns = SHEET_COLUMNS[sheetName];
  for (const [role, value] of Object.entries(values)) {
    if (value !== undefined) sheet.getCell(rowNumber, columnIndex(columns[role])).value = value;
  }
}

function planOf(workbook, products) {
  return buildStocktakePlan(workbook, products);
}

function byId(plan, id) {
  return plan.changes.find((change) => change.id === id) || null;
}

await check('accepts the nine sheets and trims headings', async () => {
  const workbook = await parsed((book) => {
    book.getWorksheet('A').getCell(1, columnIndex('C')).value = ' Quantity ';
    put(book, 'A', 2, { sku: 'A0001', name: 'Alpha', quantity: 2, ebay: 'Y', notes: 'saved note', retail: 10 });
  });
  assert.equal(workbook.ok, true);
  assert.equal(workbook.rows.length, 1);
  assert.equal(workbook.rows[0].sku, 'A0001');
});

await check('rejects a heading that is not the expected role', async () => {
  const workbook = await parsed((book) => {
    book.getWorksheet('A').getCell(1, columnIndex('C')).value = 'Price';
  });
  assert.equal(workbook.ok, false);
  assert.ok(workbook.errors.some((error) => error.sheet === 'A' && error.column === 'C'));
});

await check('rejects a missing worksheet', async () => {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('A');
  const workbook = await parseStocktakeWorkbook(Buffer.from(await book.xlsx.writeBuffer()));
  assert.equal(workbook.ok, false);
  assert.ok(workbook.errors.some((error) => error.message.includes('Worksheet B')));
});

await check('rejects category C, wrong sheet, duplicates, and bad quantities', async () => {
  const workbook = await parsed((book) => {
    put(book, 'A', 2, { sku: 'C0001', name: 'Battery', quantity: 1, retail: 10 });
    put(book, 'A', 3, { sku: 'B0001', name: 'Wrong sheet', quantity: 1, retail: 10 });
    put(book, 'A', 4, { sku: 'A0001', name: 'One', quantity: 1, retail: 10 });
    put(book, 'A', 5, { sku: 'A0001', name: 'Two', quantity: 1, retail: 10 });
    put(book, 'B', 2, { sku: 'B0002', name: 'Negative', quantity: -1, retail: 10 });
    put(book, 'B', 3, { sku: 'B0003', name: 'Fraction', quantity: 1.5, retail: 10 });
    put(book, 'D', 2, { sku: 'D0001', name: 'Formula', quantity: 1, retail: '#N/A' });
  });
  assert.equal(workbook.ok, false);
  const messages = workbook.errors.map((error) => error.message).join('\n');
  assert.match(messages, /Category C/);
  assert.match(messages, /does not belong on sheet A/);
  assert.match(messages, /duplicated/);
  assert.match(messages, /whole number/);
  assert.match(messages, /#N\/A/);
});

await check('does not zero B0819 when its quantity cell is blank', async () => {
  const workbook = await parsed((book) => {
    put(book, 'B', 2, { sku: 'B0819', name: 'Counted board', ebay: 'Y', notes: 'saved note', retail: 10 });
  });
  const plan = planOf(workbook, [product({ id: 8, sku: 'B0819', quantity: 4, name: 'Counted board' })]);
  assert.equal(workbook.ok, true);
  assert.equal(byId(plan, 'zero:B0819'), null);
  assert.equal(byId(plan, 'quantity:B0819'), null);
  assert.ok(plan.reviews.some((item) => item.sku === 'B0819' && item.kind === 'blank-quantity'));
});

await check('flags an existing placeholder and ignores an empty one', async () => {
  const workbook = await parsed((book) => {
    put(book, 'A', 2, { sku: 'A0002' });
    put(book, 'A', 3, { sku: 'A0003' });
  });
  const plan = planOf(workbook, [product({ id: 2, sku: 'A0002', quantity: 3, name: 'Already there' })]);
  assert.equal(byId(plan, 'zero:A0002'), null);
  assert.equal(byId(plan, 'create:A0003'), null);
  assert.ok(plan.reviews.some((item) => item.sku === 'A0002' && item.kind === 'placeholder'));
  assert.ok(plan.reviews.some((item) => item.sku === 'A0003' && /ignored/.test(item.message)));
});

await check('clears blank notes, keeps a blank name, and keeps a blank retail price', async () => {
  const workbook = await parsed((book) => {
    put(book, 'A', 2, { sku: 'A0001', name: '', quantity: 2, ebay: 'Y', notes: '', retail: null });
  });
  const plan = planOf(workbook, [product()]);
  assert.equal(byId(plan, 'name:A0001'), null);
  assert.equal(byId(plan, 'retail:A0001'), null);
  const notes = byId(plan, 'notes:A0001');
  assert.equal(notes.after, null);
  assert.match(notes.warning, /clear the saved note/);
});

await check('holds numeric zero retail for review and recalculates only a real retail change', async () => {
  const workbook = await parsed((book) => {
    put(book, 'A', 2, { sku: 'A0001', name: 'Existing', quantity: 2, ebay: 'Y', notes: 'saved note', retail: 20 });
    put(book, 'B', 2, { sku: 'B0001', name: 'Zero price', quantity: 1, ebay: '', notes: '', retail: 0 });
  });
  const plan = planOf(workbook, [
    product(),
    product({ id: 3, sku: 'B0001', name: 'Zero price', notes: null, retail: 15, cost: 3, fees: 4, on_ebay: 0, ebay_status: 'not_listed', quantity: 1 }),
  ]);
  const retail = byId(plan, 'retail:A0001');
  assert.equal(retail.after.retail, 20);
  assert.equal(retail.after.cost, 4);
  assert.equal(retail.after.fees, 5);
  assert.equal(retail.before.cost, 1);
  assert.equal(retail.before.fees, 9);
  const zero = byId(plan, 'retail:B0001');
  assert.equal(zero.included, false);
  assert.equal(zero.review, true);
  assert.equal(byId(plan, 'retail:A0001').after.postage, 4.65);
});

await check('plans listed increases, returns from zero, and counted zeros without an auction update', async () => {
  const workbook = await parsed((book) => {
    put(book, 'A', 2, { sku: 'A0001', name: 'Existing', quantity: 5, ebay: 'Y', notes: 'saved note', retail: 10 });
    put(book, 'D', 2, { sku: 'D0001', name: 'Back', quantity: 2, ebay: 'Y', notes: '', retail: 10 });
    put(book, 'F', 2, { sku: 'F0001', name: 'Gone', quantity: 0, ebay: '', notes: '', retail: 10 });
    put(book, 'P', 2, { sku: 'P0001', name: 'Auction', quantity: 4, ebay: 'A', notes: '', retail: 10 });
  });
  const plan = planOf(workbook, [
    product(),
    product({ id: 4, sku: 'D0001', name: 'Back', quantity: 0, on_ebay: 0, ebay_status: 'not_listed', notes: null, postage: 0, postage_group: null }),
    product({ id: 5, sku: 'F0001', name: 'Gone', quantity: 3, on_ebay: 1, ebay_status: 'listed', notes: null }),
    product({ id: 6, sku: 'P0001', name: 'Auction', quantity: 1, on_ebay: 0, ebay_status: 'not_listed', notes: null }),
  ]);
  assert.ok(byId(plan, 'ebay-update:A0001'));
  assert.equal(byId(plan, 'quantity:A0001').after, 5);
  const back = byId(plan, 'ebay-status:D0001');
  assert.equal(back.after.ebay_status, 'ready_to_list');
  assert.equal(byId(plan, 'ebay-update:D0001'), null);
  assert.equal(back.review, true);
  const gone = byId(plan, 'ebay-status:F0001');
  assert.equal(gone.after.ebay_status, 'not_listed');
  assert.equal(byId(plan, 'ebay-update:F0001'), null);
  assert.equal(byId(plan, 'ebay-update:P0001'), null);
  assert.equal(byId(plan, 'quantity:P0001').included, false);
  assert.equal(plan.auctionSupported, false);
});

await check('proposes missing products for zero and leaves category C alone', async () => {
  const workbook = await parsed((book) => {
    put(book, 'A', 2, { sku: 'A0001', name: 'Existing', quantity: 2, ebay: 'Y', notes: 'saved note', retail: 10 });
  });
  const plan = planOf(workbook, [
    product(),
    product({ id: 7, sku: 'R0001', name: 'Missing', quantity: 6, on_ebay: 0, ebay_status: 'not_listed', notes: null }),
    product({ id: 9, sku: 'C0001', name: 'Retired', quantity: 4, on_ebay: 0, ebay_status: 'not_listed', notes: null }),
  ]);
  assert.equal(byId(plan, 'zero:R0001').after.quantity, 0);
  assert.equal(byId(plan, 'zero:R0001').after.ebay_status, 'not_listed');
  assert.equal(byId(plan, 'zero:C0001'), null);
});

await check('warns below 80 percent coverage and drops a dependent eBay update', async () => {
  const workbook = await parsed((book) => {
    put(book, 'A', 2, { sku: 'A0001', name: 'Existing', quantity: 5, ebay: 'Y', notes: 'saved note', retail: 10 });
  });
  const products = [
    product(),
    product({ id: 11, sku: 'A0002', name: 'Two', quantity: 1 }),
    product({ id: 12, sku: 'A0003', name: 'Three', quantity: 1 }),
    product({ id: 13, sku: 'A0004', name: 'Four', quantity: 1 }),
    product({ id: 14, sku: 'A0005', name: 'Five', quantity: 1 }),
  ];
  const plan = planOf(workbook, products);
  assert.equal(plan.coverage.low, true);
  assert.equal(plan.coverage.contained, 1);
  assert.equal(plan.coverage.namedExisting, 5);
  const withoutQuantity = selectChanges(plan, { 'quantity:A0001': false });
  assert.equal(withoutQuantity.some((change) => change.id === 'ebay-update:A0001'), false);
  assert.equal(withoutQuantity.some((change) => change.id === 'quantity:A0001'), false);
  const unlist = planOf(await parsed((book) => {
    put(book, 'A', 2, { sku: 'A0001', name: 'Existing', quantity: 5, ebay: '', notes: 'saved note', retail: 10 });
  }), [product()]);
  assert.equal(byId(unlist, 'ebay-status:A0001').after.ebay_status, 'not_listed');
  assert.equal(selectChanges(unlist, {}).some((change) => change.id === 'ebay-update:A0001'), false);
  assert.equal(selectChanges(unlist, { 'ebay-status:A0001': false }).some((change) => change.id === 'ebay-update:A0001'), true);
});

await check('creates a validated new SKU without a pending eBay update', async () => {
  const workbook = await parsed((book) => {
    put(book, 'G', 2, { sku: 'G0008', name: 'New item', quantity: 3, ebay: 'Y', notes: 'fresh', retail: 40 });
  });
  const plan = planOf(workbook, []);
  const created = byId(plan, 'create:G0008');
  assert.equal(created.after.quantity, 3);
  assert.equal(created.after.ebay_status, 'listed');
  assert.equal(created.after.cost, 8);
  assert.equal(byId(plan, 'ebay-update:G0008'), null);
  assert.equal(byId(plan, 'postage:G0008').included, false);
});

await check('apply writes only included fields and refuses a stale snapshot', async () => {
  const workbook = await parsed((book) => {
    put(book, 'A', 2, { sku: 'A0001', name: 'Renamed', quantity: 5, ebay: 'Y', notes: '', retail: 20 });
  });
  const existing = product();
  const plan = planOf(workbook, [existing]);
  const calls = [];
  const client = {
    async query(text, params) {
      calls.push({ text, params });
      if (text.includes('FROM products')) return { rows: [existing] };
      if (text.includes('UPDATE ebay_updates')) return { rows: [] };
      return { rows: [{ id: existing.id }] };
    },
  };
  const preview = {
    plan,
    snapshots: { [existing.id]: snapshotOf(existing) },
  };
  const report = await applyStocktake(client, preview, {});
  const update = calls.find((call) => call.text.startsWith('UPDATE products'));
  assert.ok(update);
  assert.doesNotMatch(update.text, /battery_health|server_|ebay_notes|needs_pics|code/);
  assert.match(update.text, /name =/);
  assert.match(update.text, /notes =/);
  assert.match(update.text, /retail =/);
  assert.match(update.text, /cost =/);
  assert.match(update.text, /fees =/);
  assert.match(update.text, /quantity =/);
  assert.doesNotMatch(update.text, /postage/);
  assert.ok(calls.some((call) => call.text.includes('INSERT INTO ebay_updates')));
  assert.ok(report.appliedCount > 0);

  calls.length = 0;
  const stale = { ...existing, quantity: 9 };
  client.query = async (text) => {
    calls.push({ text });
    if (text.includes('FROM products')) return { rows: [stale] };
    return { rows: [] };
  };
  await assert.rejects(() => applyStocktake(client, preview, {}), /changed after the preview/);
  assert.equal(calls.some((call) => call.text.startsWith('UPDATE')), false);
});

function reorderedSnapshot(item) {
  const snapshot = snapshotOf(item);
  const reordered = {};
  for (const key of Object.keys(snapshot).reverse()) reordered[key] = snapshot[key];
  reordered.id = String(reordered.id);
  reordered.quantity = String(reordered.quantity);
  reordered.retail = Number(reordered.retail).toFixed(2);
  reordered.cost = Number(reordered.cost).toFixed(2);
  reordered.fees = Number(reordered.fees).toFixed(2);
  reordered.postage = Number(reordered.postage).toFixed(2);
  reordered.on_ebay = String(reordered.on_ebay);
  return reordered;
}

await check('matches identical snapshots despite key order, product order, and numeric text', async () => {
  const first = product();
  const second = product({
    id: 2,
    sku: 'A0002',
    name: 'Second',
    notes: null,
    quantity: 4,
    retail: 5,
    cost: 1,
    fees: 1.25,
    on_ebay: 0,
    ebay_status: 'not_listed',
  });
  const categoryC = product({ id: 3, sku: 'C0001', name: 'Battery', quantity: 3, on_ebay: 0, ebay_status: 'not_listed' });
  const workbook = await parsed((book) => {
    put(book, 'A', 2, { sku: 'A0001', name: 'Renamed', quantity: 5, ebay: 'Y', notes: '', retail: 20 });
    put(book, 'A', 3, { sku: 'A0002', name: 'Second', quantity: 4, notes: '', retail: 5 });
  });
  const plan = planOf(workbook, [first, second, categoryC]);
  assert.equal(plan.errors.length, 0);
  const stored = {
    [String(second.id)]: reorderedSnapshot(second),
    [String(first.id)]: reorderedSnapshot(first),
  };
  assert.equal(sameSnapshot(first, stored[first.id]), true);
  assert.notEqual(JSON.stringify(snapshotOf(first)), JSON.stringify(stored[first.id]));
  const calls = [];
  const client = {
    async query(text) {
      calls.push(text);
      if (text.includes('FROM products')) return { rows: [categoryC, second, first] };
      if (text.includes('UPDATE ebay_updates')) return { rows: [] };
      return { rows: [{ id: first.id }] };
    },
  };
  const report = await applyStocktake(client, { plan, snapshots: stored }, {});
  assert.ok(report.appliedCount > 0);
  assert.ok(calls.some((text) => text.startsWith('UPDATE products')));

  calls.length = 0;
  client.query = async (text) => {
    calls.push(text);
    if (text.includes('FROM products')) return { rows: [first, second, categoryC] };
    return { rows: [] };
  };
  await assert.rejects(
    () => applyStocktake(client, { plan, snapshots: { [first.id]: snapshotOf(first) } }, {}),
    /changed after the preview/
  );
  await assert.rejects(
    () => applyStocktake(client, { plan, snapshots: {} }, {}),
    /changed after the preview/
  );
  assert.equal(calls.some((text) => text.startsWith('UPDATE') || text.startsWith('INSERT INTO products')), false);
});

await check('keeps null, blank, zero and false distinct and detects each snapshot field', async () => {
  const current = snapshotOf(product());
  assert.equal(sameSnapshotFields(current, { ...current, notes: '' }), false);
  assert.equal(sameSnapshotFields({ ...current, notes: null }, { ...current, notes: '' }), false);
  assert.equal(sameSnapshotFields({ ...current, name: '' }, { ...current, name: null }), false);
  assert.equal(sameSnapshotFields({ ...current, postage: 0 }, { ...current, postage: null }), false);
  assert.equal(sameSnapshotFields({ ...current, postage: 0 }, { ...current, postage: false }), false);
  assert.equal(sameSnapshotFields({ ...current, postage: 0 }, { ...current, postage: '' }), false);
  assert.equal(sameSnapshotFields({ ...current, quantity: 0 }, { ...current, quantity: null }), false);
  assert.equal(sameSnapshotFields({ ...current, quantity: 0 }, { ...current, quantity: false }), false);
  assert.equal(sameSnapshotFields({ ...current, on_ebay: 0 }, { ...current, on_ebay: false }), false);
  assert.equal(sameSnapshot(product({ notes: null }), { ...snapshotOf(product({ notes: null })), notes: '' }), false);
  assert.equal(sameSnapshot(product({ quantity: 0 }), { ...snapshotOf(product({ quantity: 0 })), quantity: null }), false);
  assert.equal(sameSnapshot(product({ postage: 0 }), { ...snapshotOf(product({ postage: 0 })), postage: false }), false);

  const numeric = {
    ...current,
    id: '1',
    quantity: '2',
    retail: '10.00',
    cost: '1.000',
    fees: '9.0',
    postage: '4.6500',
    on_ebay: '1',
  };
  assert.equal(sameSnapshotFields(current, numeric), true);
  assert.equal(sameSnapshot(product(), numeric), true);

  const replacements = {
    id: 99,
    sku: 'A0002',
    name: 'Other',
    notes: 'other note',
    quantity: 9,
    retail: 11,
    cost: 2,
    fees: 3,
    postage: 1,
    postage_group: 'courier',
    on_ebay: 0,
    ebay_status: 'not_listed',
    code: 'OTHER',
  };
  assert.deepEqual(SNAPSHOT_FIELDS, Object.keys(replacements));
  for (const field of SNAPSHOT_FIELDS) {
    assert.equal(sameSnapshotFields(current, { ...current, [field]: replacements[field] }), false, field);
  }
  const withoutCode = { ...current };
  delete withoutCode.code;
  assert.equal(sameSnapshotFields(current, withoutCode), false);
});

console.log(`${passed} tests passed`);
