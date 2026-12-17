import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assessInventoryAddMigration, RAILWAY_TARGETS } from '../src/inventoryAddMigration.js';
import {
  classifyInventoryAdd,
  inventoryAddLockKeys,
  normalizedMatchText,
} from '../src/inventoryAddMatching.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'public/inventory-add.html'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'scripts/migrateInventoryAddSubmissions.js'), 'utf8');

function product(overrides) {
  return {
    id: 1,
    sku: 'F1000',
    code: null,
    name: 'ZX1',
    notes: null,
    quantity: 2,
    retail: '8.50',
    ...overrides,
  };
}

function classify(overrides) {
  return classifyInventoryAdd({
    prefix: 'F',
    code: 'ZX1',
    notes: null,
    quantity: 1,
    matches: [product()],
    ...overrides,
  });
}

console.log('--- exact full names ---');
const descriptive = classify({
  prefix: 'D',
  code: 'macbook air a1932 screen rose gold',
  matches: [
    product({
      id: 10,
      sku: 'D1000',
      name: 'MACBOOK AIR A1932 SCREEN ROSE GOLD',
      quantity: 0,
      retail: '25.00',
    }),
  ],
});
assert.equal(descriptive.kind, 'increment');
assert.equal(descriptive.product.id, 10);
assert.equal(normalizedMatchText('A B'), normalizedMatchText('ab'));

const shortName = classify();
assert.equal(shortName.kind, 'increment');
assert.equal(shortName.product.sku, 'F1000');
assert.equal(shortName.product.name.length < 6, true);

console.log('--- legacy category S and conflicts ---');
const legacy = classify({
  prefix: 'S',
  code: 'syn-board-100001',
  notes: 'srgky',
  matches: [
    product({
      id: 20,
      sku: 'S1000',
      code: null,
      name: 'SYN-BOARD-100001',
      notes: 'SRGKY',
      quantity: 2,
    }),
    product({
      id: 21,
      sku: 'S1001',
      code: null,
      name: 'SYN-BOARD-100001',
      notes: 'SRGKZ',
      quantity: 1,
    }),
  ],
});
assert.equal(legacy.kind, 'increment');
assert.equal(legacy.product.id, 20);

const differentCpu = classify({
  prefix: 'S',
  code: 'SYN-BOARD-100001',
  notes: 'SR2EY',
  matches: [
    product({
      id: 20,
      sku: 'S1000',
      code: null,
      name: 'SYN-BOARD-100001',
      notes: 'SRGKY',
    }),
  ],
});
assert.equal(differentCpu.kind, 'create');

const blankNotes = classify({
  prefix: 'S',
  code: 'SYN-BOARD-200002',
  notes: 'SRFFX',
  matches: [
    product({
      id: 22,
      sku: 'S1002',
      code: null,
      name: 'SYN-BOARD-200002',
      notes: null,
      quantity: 0,
    }),
  ],
});
assert.equal(blankNotes.kind, 'confirm');
assert.equal(blankNotes.candidates.length, 1);
assert.match(blankNotes.candidates[0].reason, /only one side has notes/);
assert.equal(blankNotes.candidates[0].quantity_after, 1);

const conflicting = classify({
  code: 'VISIBLE-NAME-100',
  matches: [
    product({
      id: 30,
      sku: 'F1002',
      code: 'SAVED-999001',
      name: 'VISIBLE-NAME-100',
      quantity: 4,
    }),
  ],
});
assert.equal(conflicting.kind, 'confirm');
assert.match(conflicting.candidates[0].reason, /saved part number is different/);

console.log('--- punctuation, BIOS wording, and model numbers ---');
const punctuated = classify({
  prefix: 'A',
  code: 'lab843p',
  matches: [
    product({
      id: 40,
      sku: 'A1000',
      code: 'LA-B843P',
      name: 'Board',
      quantity: 3,
    }),
  ],
});
assert.equal(punctuated.kind, 'increment');
assert.equal(punctuated.product.id, 40);

const bios = classify({
  prefix: 'S',
  code: 'SYN-BOARD-100001 - BIOS PASSWORD',
  notes: 'SRGKY',
  matches: [
    product({
      id: 20,
      sku: 'S1000',
      code: null,
      name: 'SYN-BOARD-100001',
      notes: 'SRGKY',
      quantity: 2,
      retail: '40.00',
    }),
  ],
});
assert.equal(bios.kind, 'confirm');
assert.match(bios.candidates[0].reason, /extra wording/);
assert.equal(bios.candidates[0].quantity, 2);
assert.equal(bios.candidates[0].quantity_after, 3);
assert.equal(bios.candidates[0].retail, '40.00');
assert.equal(bios.candidates[0].code, '');
assert.equal(bios.candidates[0].part_number, 'SYN-BOARD-100001');

const faulty = classify({
  code: '610-003396-01 FAULTY',
  matches: [product({ id: 41, sku: 'F1003', code: '610-003396-01', name: '610-003396-01' })],
});
assert.equal(faulty.kind, 'confirm');

const modelOnly = classify({
  prefix: 'F',
  code: 'MACBOOK AIR A1932 TRACKPAD',
  matches: [
    product({
      id: 42,
      sku: 'F1004',
      code: null,
      name: 'A1932 Trackpad Rose',
    }),
  ],
});
assert.equal(modelOnly.kind, 'create');

console.log('--- several exact matches and category boundaries ---');
const several = classify({
  code: 'SHARED NAME 100',
  matches: [
    product({ id: 50, sku: 'F2000', name: 'SHARED NAME 100' }),
    product({ id: 51, sku: 'F2001', name: 'SHARED NAME 100' }),
  ],
});
assert.equal(several.kind, 'confirm');
assert.equal(several.candidates.length, 2);
assert.equal(several.candidates.every((row) => row.match_class === 'exact'), true);

const oneExactBesidePossible = classify({
  prefix: 'S',
  code: '19746-1',
  notes: 'SRGKY',
  matches: [
    product({ id: 60, sku: 'S3000', code: '19746-1', name: 'Board', notes: 'SRGKY' }),
    product({
      id: 61,
      sku: 'S3001',
      code: null,
      name: '19746-1 - BIOS PASSWORD',
      notes: 'SRGKY',
    }),
  ],
});
assert.equal(oneExactBesidePossible.kind, 'increment');
assert.equal(oneExactBesidePossible.product.id, 60);

const cross = classify({
  prefix: 'B',
  code: 'CROSS-100001',
  matches: [product({ id: 70, sku: 'S4000', code: 'CROSS-100001', name: 'CROSS-100001' })],
});
assert.equal(cross.kind, 'create');

assert.equal(classify({ prefix: 'E', code: 'SERVER-100001', matches: [product()] }).kind, 'create');
assert.equal(classify({ prefix: 'C', code: 'ABC123', matches: [] }).kind, 'retired_c');

console.log('--- lock keys ---');
const compact = inventoryAddLockKeys({ prefix: 'A', code: 'lab843p' });
const punctuatedKeys = inventoryAddLockKeys({ prefix: 'a', code: 'LA-B843P' });
assert.deepEqual(compact, punctuatedKeys);

const plain = inventoryAddLockKeys({ prefix: 'S', code: '19746-1' });
const longer = inventoryAddLockKeys({ prefix: 'S', code: '19746-1 - BIOS PASSWORD' });
assert.equal(plain.some((key) => longer.includes(key) && key.includes('|part:')), true);
assert.equal(plain.includes('cat:S|sku-alloc'), true);

console.log('--- confirmation screen ---');
assert.match(html, /No stock has been added yet/);
assert.match(html, /id="pickerAddBtn" disabled>Add to selected SKU/);
assert.match(html, /id="pickerCreateBtn">Create a separate product/);
assert.match(html, /id="pickerCancelBtn">Cancel/);
assert.match(html, /Product name:/);
assert.match(html, /Part number:/);
assert.match(html, /Current quantity:/);
assert.match(html, /Quantity after increment:/);
assert.match(html, /Retail price:/);
assert.match(html, /submission_id/);
assert.match(html, /inventory-add-unresolved/);
assert.match(html, /AbortSignal\.timeout/);
assert.match(html, /Restore unresolved submission/);
assert.match(html, /part_number/);
assert.match(html, /<input type="radio" name="pick" \/>/);
assert.equal(html.includes('name="pick" checked'), false);
assert.match(html, /selectedPickId = null/);
const cancelHandler = html.split('"#pickerCancelBtn"')[1].split('"#pickerAddBtn"')[0];
assert.equal(cancelHandler.includes('submitAddSmart'), false);
assert.equal(cancelHandler.includes('fetch'), false);
assert.match(html, /Motherboards with different processors must use different Notes and will receive separate SKUs\./);

console.log('--- migration guard ---');
const connectAt = migration.indexOf('new pg.Client');
assert.ok(connectAt > migration.indexOf('NODE_ENV'));
assert.ok(connectAt > migration.indexOf('railway'));
assert.ok(connectAt > migration.indexOf('stocktake_workbook_test'));
const refused = spawnSync(process.execPath, ['scripts/migrateInventoryAddSubmissions.js'], {
  cwd: root,
  env: { NODE_ENV: 'production', DATABASE_URL: '' },
  encoding: 'utf8',
});
assert.notEqual(refused.status, 0);
assert.match(refused.stderr, /Refusing to migrate/);
assert.equal(refused.stdout.includes('created and verified'), false);
assert.equal(migration.includes('dotenv/config'), false);

const production = RAILWAY_TARGETS.production;
const productionEnv = {
  NODE_ENV: 'production',
  ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_PRODUCTION',
  INVENTORY_ADD_SUBMISSIONS_DATABASE: 'railway',
  RAILWAY_PROJECT_ID: production.projectId,
  RAILWAY_ENVIRONMENT_ID: production.environmentId,
  RAILWAY_SERVICE_ID: production.serviceId,
  RAILWAY_SERVICE_NAME: production.serviceName,
  INVENTORY_ADD_SUBMISSIONS_RAILWAY_PROJECT: production.projectId,
  INVENTORY_ADD_SUBMISSIONS_RAILWAY_ENVIRONMENT: production.environmentId,
  INVENTORY_ADD_SUBMISSIONS_RAILWAY_SERVICE: production.serviceId,
  INVENTORY_ADD_SUBMISSIONS_BACKUP_ID: '15',
  INVENTORY_ADD_SUBMISSIONS_BACKUP_NOT_BEFORE: '2026-12-17T00:00:00.000Z',
};
assert.equal(assessInventoryAddMigration(productionEnv).ok, true);
assert.equal(assessInventoryAddMigration({ ...productionEnv, RAILWAY_SERVICE_ID: 'wrong' }).ok, false);
assert.equal(
  assessInventoryAddMigration({ ...productionEnv, INVENTORY_ADD_SUBMISSIONS_DATABASE: 'inventory_add_demo' }).ok,
  false
);
assert.equal(assessInventoryAddMigration({ ...productionEnv, INVENTORY_ADD_SUBMISSIONS_BACKUP_ID: '' }).ok, false);
assert.match(
  assessInventoryAddMigration({
    NODE_ENV: 'development',
    ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT',
    INVENTORY_ADD_SUBMISSIONS_DATABASE: 'railway',
  }).message,
  /disposable development database/
);
assert.match(
  assessInventoryAddMigration({
    NODE_ENV: 'development',
    ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT',
    INVENTORY_ADD_SUBMISSIONS_DATABASE: 'stocktake_workbook_test',
  }).message,
  /disposable development database/
);
assert.match(
  assessInventoryAddMigration({
    NODE_ENV: 'development',
    ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT',
    INVENTORY_ADD_SUBMISSIONS_DATABASE: 'inventory_add_local',
    RAILWAY_PROJECT_ID: production.projectId,
  }).message,
  /cannot target Stock App production/
);

console.log('inventory add matching tests passed');
