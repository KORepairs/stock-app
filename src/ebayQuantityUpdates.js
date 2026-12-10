// Listed eBay quantity-increase queue. Does not change product quantity.
// Callers must run this in the same transaction that locked and updated the product.

export const LISTED_ON_EBAY_FLAG = 1;
const PG_INTEGER_MAX = 2147483647;

export function productIsAlreadyListed(product) {
  return Number(product?.on_ebay) === LISTED_ON_EBAY_FLAG;
}

export function parseEbayUpdateQuantity(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value > PG_INTEGER_MAX) return null;
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?[0-9]+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n > PG_INTEGER_MAX) return null;
    return n;
  }
  return null;
}

export function planEbayQuantityUpdate({ oldQty, newQty, listed } = {}) {
  const previous = parseEbayUpdateQuantity(oldQty);
  const next = parseEbayUpdateQuantity(newQty);
  if (previous == null || next == null) {
    return { action: 'none', reason: 'invalid_quantity' };
  }
  if (!(next > previous)) {
    return { action: 'none', reason: next === previous ? 'unchanged' : 'decrease' };
  }
  if (!(previous > 0)) {
    return {
      action: 'none',
      reason: previous === 0 ? 'zero_to_positive' : 'non_positive_previous',
    };
  }
  if (!listed) {
    return { action: 'none', reason: 'not_listed' };
  }
  return {
    action: 'record',
    oldQty: previous,
    newQty: next,
    delta: next - previous,
  };
}

export function applyPendingConsolidation(pending, incomingNewQty) {
  const oldQty = Number(pending?.old_qty) || 0;
  const currentNew = Number(pending?.new_qty) || 0;
  const incoming = Number(incomingNewQty) || 0;
  const nextNew = Math.max(currentNew, incoming);
  return {
    old_qty: oldQty,
    new_qty: nextNew,
    delta: nextNew - oldQty,
  };
}

export const SELECT_PENDING_EBAY_UPDATE_FOR_UPDATE_SQL = `
    SELECT id
    FROM ebay_updates
    WHERE sku = $1
      AND COALESCE(done, false) = false
    ORDER BY created_at ASC, id ASC
    LIMIT 1
    FOR UPDATE
`;

export const UPDATE_PENDING_EBAY_UPDATE_SQL = `
    WITH pending AS (
      SELECT id
      FROM ebay_updates
      WHERE sku = $2
        AND COALESCE(done, false) = false
      ORDER BY created_at ASC, id ASC
      LIMIT 1
      FOR UPDATE
    )
    UPDATE ebay_updates
    SET
      new_qty = GREATEST(new_qty, $1::integer),
      delta = GREATEST(new_qty, $1::integer) - old_qty
    WHERE id = (SELECT id FROM pending)
    RETURNING *
`;

export const INSERT_PENDING_EBAY_UPDATE_SQL = `
    INSERT INTO ebay_updates (sku, code, delta, old_qty, new_qty, note)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING *
`;

export async function recordListedQuantityIncreasePG(
  { sku, code = null, oldQty, newQty, listed, note = null } = {},
  queryFn
) {
  if (typeof queryFn !== 'function') {
    throw new Error('recordListedQuantityIncreasePG requires a query function');
  }

  const listedFlag =
    listed == null ? false : listed === true || listed === LISTED_ON_EBAY_FLAG;
  const plan = planEbayQuantityUpdate({ oldQty, newQty, listed: listedFlag });
  if (plan.action !== 'record') {
    return { action: 'none', reason: plan.reason, row: null };
  }

  const skuKey = String(sku || '');
  const { rows: updatedRows } = await queryFn(UPDATE_PENDING_EBAY_UPDATE_SQL, [
    plan.newQty,
    skuKey,
  ]);
  if (updatedRows[0]) {
    return { action: 'updated', reason: null, row: updatedRows[0] };
  }

  const { rows: insertedRows } = await queryFn(INSERT_PENDING_EBAY_UPDATE_SQL, [
    skuKey,
    code == null ? null : String(code),
    plan.delta,
    plan.oldQty,
    plan.newQty,
    note == null ? null : String(note),
  ]);
  return { action: 'inserted', reason: null, row: insertedRows[0] };
}
