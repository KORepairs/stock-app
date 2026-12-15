import { recordListedQuantityIncreasePG } from './ebayQuantityUpdates.js';
import { inReconciliationScope, normaliseProduct, selectChanges, snapshotOf } from './stocktakePlan.js';

export function stocktakeError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.expose = true;
  return error;
}

const STALE_MESSAGE = 'The stock records changed after the preview. Upload the workbook again. Nothing was saved.';

export const SNAPSHOT_FIELDS = [
  'id',
  'sku',
  'name',
  'notes',
  'quantity',
  'retail',
  'cost',
  'fees',
  'postage',
  'postage_group',
  'on_ebay',
  'ebay_status',
  'code',
];

const NUMERIC_SNAPSHOT_FIELDS = new Set([
  'id',
  'quantity',
  'retail',
  'cost',
  'fees',
  'postage',
  'on_ebay',
]);

const DECIMAL_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function normalizeSnapshotField(field, value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!NUMERIC_SNAPSHOT_FIELDS.has(field)) return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return value;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!DECIMAL_TEXT.test(trimmed)) return value;
    const number = Number(trimmed);
    if (!Number.isFinite(number)) return value;
    return Object.is(number, -0) ? 0 : number;
  }
  return value;
}

export function sameSnapshotFields(left, right) {
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  for (const field of SNAPSHOT_FIELDS) {
    if (!Object.is(normalizeSnapshotField(field, left[field]), normalizeSnapshotField(field, right[field]))) {
      return false;
    }
  }
  return true;
}

export function sameSnapshot(left, right) {
  return sameSnapshotFields(snapshotOf(left), right);
}

export async function applyStocktake(client, preview, included) {
  if (!preview?.plan || preview.plan.errors?.length) {
    throw stocktakeError(400, 'The workbook has validation errors. Nothing was saved.');
  }

  const selected = selectChanges(preview.plan, included || {});
  const selectedIds = new Set(selected.map((item) => item.id));
  const excluded = preview.plan.changes
    .filter((item) => !selectedIds.has(item.id))
    .map(publicChange);
  const { rows } = await client.query(
    `SELECT id, sku, code, name, notes, quantity, retail, cost, fees, postage, postage_group,
            on_ebay, ebay_status
       FROM products
      ORDER BY id
        FOR UPDATE`
  );
  const locked = rows.map(normaliseProduct);
  const lockedScope = locked.filter((product) => inReconciliationScope(product.sku));
  const expected = new Map(Object.entries(preview.snapshots || {}).map(([id, snapshot]) => [Number(id), snapshot]));
  const lockedById = new Map(lockedScope.map((product) => [product.id, product]));

  if (lockedById.size !== expected.size) throw stocktakeError(409, STALE_MESSAGE);
  for (const [id, snapshot] of expected) {
    const current = lockedById.get(id);
    if (!current || !sameSnapshot(current, snapshot)) throw stocktakeError(409, STALE_MESSAGE);
  }

  const groups = new Map();
  for (const change of selected) {
    const list = groups.get(change.sku) || [];
    list.push(change);
    groups.set(change.sku, list);
  }

  const applied = [];
  for (const [sku, group] of groups) {
    const create = group.find((item) => item.kind === 'create');
    if (create) {
      const postage = group.find((item) => item.kind === 'postage');
      const inserted = await insertProduct(client, create, postage);
      applied.push({ ...publicChange(create), productId: inserted.id });
      if (postage) applied.push(publicChange(postage));
      continue;
    }

    const product = locked.find((item) => item.sku === sku && inReconciliationScope(item.sku));
    if (!product) throw stocktakeError(409, STALE_MESSAGE);

    const update = group.find((item) => item.kind === 'ebay-update');
    if (update && product.on_ebay === 1) {
      const status = group.find((item) => item.kind === 'ebay-status');
      const staysListed = !status || status.after.ebay_status === 'listed';
      if (staysListed) {
        await recordListedQuantityIncreasePG({
          sku: product.sku,
          code: product.code,
          oldQty: product.quantity,
          newQty: update.after.newQty,
          listed: true,
          note: 'Full stocktake reconciliation',
        }, (text, params) => client.query(text, params));
        applied.push(publicChange(update));
      }
    }

    const sets = [];
    const params = [];
    const add = (column, value) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };

    const quantity = group.find((item) => item.kind === 'quantity');
    const zero = group.find((item) => item.kind === 'zero');
    const name = group.find((item) => item.kind === 'name');
    const notes = group.find((item) => item.kind === 'notes');
    const retail = group.find((item) => item.kind === 'retail');
    const status = group.find((item) => item.kind === 'ebay-status');
    const postage = group.find((item) => item.kind === 'postage');

    if (zero) {
      add('quantity', 0);
      add('ebay_status', 'not_listed');
      add('on_ebay', 0);
    } else if (quantity) {
      add('quantity', quantity.after);
    }
    if (name) add('name', name.after);
    if (notes) add('notes', notes.after);
    if (retail) {
      add('retail', retail.after.retail);
      add('cost', retail.after.cost);
      add('fees', retail.after.fees);
    }
    if (!zero && status) {
      add('ebay_status', status.after.ebay_status);
      add('on_ebay', status.after.on_ebay);
    }
    if (postage) {
      add('postage', postage.after.postage);
      add('postage_group', postage.after.postage_group);
    }

    if (sets.length) {
      params.push(product.id);
      await client.query(
        `UPDATE products SET ${sets.join(', ')} WHERE id = $${params.length}`,
        params
      );
    }
    for (const item of group) {
      if (item.kind !== 'ebay-update') applied.push(publicChange(item));
    }
  }

  return {
    applied,
    appliedCount: applied.length,
    excluded,
    selected,
  };
}

async function insertProduct(client, create, postage) {
  const after = create.after;
  try {
    const { rows } = await client.query(
      `INSERT INTO products
        (sku, code, name, notes, on_ebay, ebay_status, ebay_notes, cost, retail, fees,
         postage, postage_group, needs_pics, battery_health, server_cpu_1, server_cpu_2,
         server_ram, server_hdd, quantity)
       VALUES
        ($1, NULL, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, 'Y', NULL, NULL, NULL, NULL, NULL, $11)
       RETURNING id`,
      [
        after.sku,
        after.name,
        after.notes,
        after.on_ebay,
        after.ebay_status,
        after.cost,
        after.retail,
        after.fees,
        postage ? postage.after.postage : 0,
        postage ? postage.after.postage_group : null,
        after.quantity,
      ]
    );
    return rows[0];
  } catch (error) {
    if (error && error.code === '23505') {
      throw stocktakeError(409, 'A product with this SKU already exists. Nothing was saved.');
    }
    throw error;
  }
}

function publicChange(change) {
  return {
    id: change.id,
    sku: change.sku,
    category: change.category,
    kind: change.kind,
    before: change.before,
    after: change.after,
    warning: change.warning,
  };
}
