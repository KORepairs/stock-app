import { STOCKTAKE_CATEGORIES } from './stocktakeWorkbook.js';
import { canonicalSku } from './retiredCategoryC.js';
import { isPostageAssigned, resolvePostageAssignment } from './postageAutoAssignment.js';

export const COVERAGE_THRESHOLD = 0.8;

const AUCTION_LIMITATION =
  'Auction listings are not supported. This row is held for manual review and will not be treated as a fixed-price listing or create an eBay quantity update.';

export function money2(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.round(number * 100) / 100;
}

export function rawMoney(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function unitProfit(retail, cost, fees, postage) {
  if ([retail, cost, fees, postage].some((value) => value == null || !Number.isFinite(Number(value)))) return null;
  return Number(retail) - Number(cost) - Number(fees) - Number(postage);
}

export function categoryOf(sku) {
  const canonical = canonicalSku(sku);
  return canonical ? canonical.charAt(0) : '';
}

export function inReconciliationScope(sku) {
  const category = categoryOf(sku);
  return STOCKTAKE_CATEGORIES.includes(category);
}

export function normaliseProduct(row) {
  const sku = canonicalSku(row.sku);
  const notes = row.notes == null ? '' : String(row.notes).trim();
  return {
    id: Number(row.id),
    sku,
    category: categoryOf(sku),
    name: row.name == null ? '' : String(row.name).trim(),
    notes: notes === '' ? null : notes,
    quantity: Number.isInteger(Number(row.quantity)) ? Number(row.quantity) : Number(row.quantity),
    retail: rawMoney(row.retail),
    cost: rawMoney(row.cost),
    fees: rawMoney(row.fees),
    postage: rawMoney(row.postage) ?? 0,
    postage_group: row.postage_group == null || String(row.postage_group).trim() === '' ? null : String(row.postage_group).trim(),
    on_ebay: Number(row.on_ebay) === 1 ? 1 : 0,
    ebay_status: row.ebay_status == null || String(row.ebay_status).trim() === '' ? 'not_listed' : String(row.ebay_status),
    code: row.code == null || String(row.code).trim() === '' ? null : String(row.code),
  };
}

function moneyEquals(left, right) {
  return money2(left) === money2(right);
}

function change(partial) {
  return {
    review: false,
    warning: null,
    included: true,
    ...partial,
  };
}

function financials(retail, cost, fees, postage) {
  return {
    retail: money2(retail),
    cost: rawMoney(cost),
    fees: rawMoney(fees),
    postage: rawMoney(postage) ?? 0,
    unitProfit: unitProfit(retail, cost, fees, postage),
  };
}

function sheetStatus(ebay) {
  if (ebay === 'listed') return 'listed';
  if (ebay === 'not_listed') return 'not_listed';
  return null;
}

function statusLabel(status) {
  if (status === 'listed') return 'listed';
  if (status === 'ready_to_list') return 'needs relisting';
  if (status === 'sold_on_ebay') return 'sold on eBay';
  return 'not listed';
}

export function buildStocktakePlan(workbook, products) {
  const errors = [...(workbook.errors || [])];
  const allProducts = (products || []).map(normaliseProduct).filter((product) => product.sku);
  const inScope = allProducts.filter((product) => inReconciliationScope(product.sku));
  const grouped = new Map();
  for (const product of inScope) {
    const list = grouped.get(product.sku) || [];
    list.push(product);
    grouped.set(product.sku, list);
  }
  const ambiguous = new Set();
  const bySku = new Map();
  const reviews = [];
  for (const [sku, list] of grouped) {
    if (list.length === 1) {
      bySku.set(sku, list[0]);
      continue;
    }
    ambiguous.add(sku);
    reviews.push({
      id: `review:${sku}`,
      sku,
      category: categoryOf(sku),
      kind: 'ambiguous-sku',
      included: false,
      review: true,
      message: `${sku} matches ${list.length} products. None of them will be changed or set to zero.`,
      blocksZero: true,
    });
  }
  const changes = [];
  const present = new Set();

  if (errors.length === 0) {
    for (const row of workbook.rows || []) {
      present.add(row.sku);
      if (ambiguous.has(row.sku)) continue;
      const existing = bySku.get(row.sku);
      if (row.nameBlank && row.quantityBlank) {
        reviews.push({
          id: `review:${row.sku}`,
          sku: row.sku,
          category: row.sheet,
          kind: 'placeholder',
          included: false,
          review: true,
          message: existing
            ? `${row.sku} is an empty preallocated row but already exists in the database. It will not be counted and will not be set to zero.`
            : `${row.sku} is an empty preallocated row and will be ignored.`,
          blocksZero: Boolean(existing),
        });
        continue;
      }
      if (!existing) {
        planCreate(row, changes, reviews);
        continue;
      }
      planExisting(row, existing, changes, reviews);
    }

    for (const product of inScope) {
      if (present.has(product.sku) || ambiguous.has(product.sku)) continue;
      if (product.quantity === 0 && product.ebay_status === 'not_listed' && product.on_ebay === 0) continue;
      const listed = product.on_ebay === 1 || product.ebay_status === 'listed';
      changes.push(change({
        id: `zero:${product.sku}`,
        sku: product.sku,
        category: product.category,
        kind: 'zero',
        productId: product.id,
        before: {
          quantity: product.quantity,
          ebay_status: product.ebay_status,
          on_ebay: product.on_ebay,
        },
        after: { quantity: 0, ebay_status: 'not_listed', on_ebay: 0 },
        warning: listed
          ? 'Missing from the workbook. Quantity will be set to 0 and the product marked not listed. The live eBay listing will not be changed.'
          : 'Missing from the workbook. Quantity will be set to 0. The product will not be deleted.',
      }));
    }
  }

  const namedExisting = inScope.filter((product) => product.name);
  const contained = namedExisting.filter((product) => {
    const row = (workbook.rows || []).find((item) => item.sku === product.sku);
    return Boolean(row && !row.nameBlank);
  });
  const coverageRatio = namedExisting.length === 0 ? 1 : contained.length / namedExisting.length;
  const validRows = (workbook.rows || []).filter((row) => !row.nameBlank && row.quantity != null && !row.rowErrors && row.ebay !== 'invalid');

  return {
    errors,
    changes,
    reviews,
    auctionSupported: false,
    auctionLimitation: AUCTION_LIMITATION,
    coverage: {
      namedExisting: namedExisting.length,
      contained: contained.length,
      ratio: coverageRatio,
      low: coverageRatio < COVERAGE_THRESHOLD,
    },
    counts: {
      validWorkbookProducts: validRows.length,
      unchanged: unchangedCount(inScope, changes, reviews, present),
      quantityIncreases: changes.filter((item) => item.kind === 'quantity' && item.after > item.before).length,
      quantityDecreases: changes.filter((item) => item.kind === 'quantity' && item.after < item.before).length,
      missingZero: changes.filter((item) => item.kind === 'zero').length,
      creates: changes.filter((item) => item.kind === 'create').length,
      reviews: reviews.length,
    },
    scopeSkus: inScope.map((product) => product.sku),
  };
}

function unchangedCount(inScope, changes, reviews, present) {
  const touched = new Set([
    ...changes.map((item) => item.sku),
    ...reviews.filter((item) => item.kind !== 'placeholder' || item.blocksZero).map((item) => item.sku),
  ]);
  return inScope.filter((product) => present.has(product.sku) && !touched.has(product.sku)).length;
}

function planCreate(row, changes, reviews) {
  if (row.quantityBlank) {
    reviews.push({
      id: `review:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'blank-quantity',
      included: false,
      review: true,
      message: `${row.sku} is named but has a blank quantity. It will not be created or set to zero.`,
    });
    return;
  }
  if (row.nameBlank) {
    reviews.push({
      id: `review:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'blank-name',
      included: false,
      review: true,
      message: `${row.sku} has a quantity but no product name. A new product will not be created.`,
    });
    return;
  }
  if (row.rowErrors) return;

  const auction = row.ebay === 'auction';
  const retail = row.retailBlank ? 0 : money2(row.retail);
  const zeroRetail = !row.retailBlank && retail === 0;
  let ebayStatus = 'not_listed';
  let onEbay = 0;
  const warnings = [];
  if (auction) warnings.push(AUCTION_LIMITATION);
  else if (row.quantity === 0 && row.ebay === 'listed') {
    warnings.push('A new product at quantity 0 cannot be marked listed. It will stay not listed unless you exclude this create.');
  } else if (row.ebay === 'listed' && row.quantity > 0) {
    ebayStatus = 'listed';
    onEbay = 1;
    warnings.push('This new product is marked listed. No pending eBay quantity update is created because it was not listed before.');
  }
  if (row.sheet === 'S') {
    warnings.push('Category S part number will stay blank. The workbook has no part-number column.');
  }
  if (zeroRetail) warnings.push('Retail is numeric zero. Include this only if a zero price is intended.');

  changes.push(change({
    id: `create:${row.sku}`,
    sku: row.sku,
    category: row.sheet,
    kind: 'create',
    included: !auction && !zeroRetail && !(row.quantity === 0 && row.ebay === 'listed'),
    review: auction || zeroRetail || (row.quantity === 0 && row.ebay === 'listed'),
    before: null,
    after: {
      sku: row.sku,
      name: row.name,
      quantity: row.quantity,
      notes: row.notes === '' ? null : row.notes,
      ...financials(retail, retail * 0.2, retail * 0.25, 0),
      ebay_status: ebayStatus,
      on_ebay: onEbay,
      code: null,
    },
    warning: warnings.filter(Boolean).join(' ') || null,
  }));

  const postage = postageProposal({
    sku: row.sku,
    retail,
    ebay_status: ebayStatus,
    postage: 0,
    postage_group: null,
  });
  if (postage) {
    changes.push(change({
      id: `postage:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'postage',
      included: false,
      review: true,
      before: { postage: 0, postage_group: null },
      after: postage,
      warning: 'Postage is not assigned. It will stay blank unless you include this proposal.',
    }));
  }
}

function planExisting(row, existing, changes, reviews) {
  const auction = row.ebay === 'auction';
  if (row.quantityBlank) {
    reviews.push({
      id: `review:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'blank-quantity',
      included: false,
      review: true,
      message: `${row.sku} has a blank quantity. The saved quantity will stay ${existing.quantity} and will not be set to zero.`,
    });
  }

  if (!row.nameBlank && row.name !== existing.name && !row.rowErrors) {
    changes.push(change({
      id: `name:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'name',
      productId: existing.id,
      included: !auction && !row.quantityBlank,
      review: auction || row.quantityBlank,
      before: existing.name,
      after: row.name,
      warning: auction ? AUCTION_LIMITATION : null,
    }));
  }

  if (!row.rowErrors) {
    const nextNotes = row.notes === '' ? null : row.notes;
    if (nextNotes !== existing.notes) {
      changes.push(change({
        id: `notes:${row.sku}`,
        sku: row.sku,
        category: row.sheet,
        kind: 'notes',
        productId: existing.id,
        included: !auction && !row.quantityBlank,
        review: auction || row.quantityBlank,
        before: existing.notes,
        after: nextNotes,
        warning: nextNotes == null
          ? 'Blank notes in the workbook will clear the saved note.'
          : (auction ? AUCTION_LIMITATION : null),
      }));
    }
  }

  let proposedRetail = existing.retail;
  if (!row.retailBlank && !row.rowErrors && !moneyEquals(row.retail, existing.retail)) {
    const retail = money2(row.retail);
    const zeroRetail = retail === 0;
    proposedRetail = retail;
    changes.push(change({
      id: `retail:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'retail',
      productId: existing.id,
      included: !auction && !row.quantityBlank && !zeroRetail,
      review: auction || row.quantityBlank || zeroRetail,
      before: financials(existing.retail, existing.cost, existing.fees, existing.postage),
      after: financials(retail, retail * 0.2, retail * 0.25, existing.postage),
      warning: zeroRetail
        ? 'Retail is numeric zero. The saved price will stay unless you include this change. Cost and fees would be recalculated only if it is included.'
        : 'Retail change recalculates cost as 20% and fees as 25%. Postage stays as it is.',
    }));
  }

  if (!row.quantityBlank && !row.rowErrors && row.quantity !== existing.quantity) {
    changes.push(change({
      id: `quantity:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'quantity',
      productId: existing.id,
      included: !auction,
      review: auction,
      before: existing.quantity,
      after: row.quantity,
      warning: auction ? AUCTION_LIMITATION : null,
    }));
  }

  if (!row.rowErrors) planEbay(row, existing, proposedRetail, changes);
}

function planEbay(row, existing, proposedRetail, changes) {
  if (row.ebay === 'auction') {
    changes.push(change({
      id: `ebay-review:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'ebay-review',
      productId: existing.id,
      included: false,
      review: true,
      before: { ebay_status: existing.ebay_status, on_ebay: existing.on_ebay },
      after: { ebay_status: existing.ebay_status, on_ebay: existing.on_ebay },
      warning: AUCTION_LIMITATION,
    }));
    return;
  }

  const newQty = row.quantityBlank ? existing.quantity : row.quantity;
  const oldQty = existing.quantity;
  const fromZero = oldQty === 0 && newQty > 0;
  const toZero = newQty === 0;
  const sheet = sheetStatus(row.ebay);
  let workflow = existing.ebay_status;
  let conflict = false;
  const warnings = [];

  if (fromZero) {
    workflow = 'ready_to_list';
    if (sheet && sheet !== 'ready_to_list') {
      conflict = true;
      warnings.push(`Workbook says ${statusLabel(sheet)}, but a return from zero stock follows Needs relisting (ready_to_list).`);
    }
  } else if (toZero) {
    workflow = 'not_listed';
    if (sheet === 'listed') {
      conflict = true;
      warnings.push('Workbook says listed, but a zero count follows the not listed workflow.');
    }
  } else if (sheet === 'listed') {
    workflow = 'listed';
  } else if (sheet === 'not_listed') {
    workflow = 'not_listed';
    if (existing.ebay_status === 'listed' || existing.on_ebay === 1) {
      warnings.push('Workbook says not listed. The saved listing status will change only if you include it. The live eBay listing will not be changed.');
    }
  }

  const soldConflict = existing.ebay_status === 'sold_on_ebay' && workflow !== 'sold_on_ebay';
  if (soldConflict) {
    conflict = true;
    warnings.push('This product is marked sold on eBay. The stocktake will not change that status unless you include it.');
  }

  const listedNow = existing.on_ebay === 1 || existing.ebay_status === 'listed';
  if (toZero && listedNow) {
    warnings.push('This listing may still be live on eBay. The app will not change the live listing.');
  }
  if (!row.quantityBlank && newQty < oldQty && newQty > 0 && listedNow) {
    warnings.push('A quantity decrease does not create an eBay quantity update. Adjust the live listing manually if required.');
  }

  const onEbay = workflow === 'listed' ? 1 : 0;
  const statusChanges = workflow !== existing.ebay_status || onEbay !== existing.on_ebay;
  if (statusChanges) {
    changes.push(change({
      id: `ebay-status:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'ebay-status',
      productId: existing.id,
      included: !soldConflict && !row.quantityBlank,
      review: conflict || row.quantityBlank,
      before: { ebay_status: existing.ebay_status, on_ebay: existing.on_ebay },
      after: { ebay_status: workflow, on_ebay: onEbay },
      warning: warnings.join(' ') || null,
    }));
  } else if (warnings.length) {
    changes.push(change({
      id: `ebay-review:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'ebay-review',
      productId: existing.id,
      included: false,
      review: true,
      before: { ebay_status: existing.ebay_status, on_ebay: existing.on_ebay },
      after: { ebay_status: existing.ebay_status, on_ebay: existing.on_ebay },
      warning: warnings.join(' '),
    }));
  }

  const endsListed = workflow === 'listed';
  if (!row.quantityBlank && existing.on_ebay === 1 && oldQty > 0 && newQty > oldQty) {
    changes.push(change({
      id: `ebay-update:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'ebay-update',
      productId: existing.id,
      included: endsListed,
      before: { oldQty, newQty: oldQty },
      after: { oldQty, newQty },
      warning: 'This follows the quantity change. It is included only while the product stays listed. Completed eBay updates are not changed.',
    }));
  }

  const postage = postageProposal({
    sku: row.sku,
    retail: proposedRetail ?? 0,
    ebay_status: workflow,
    postage: existing.postage,
    postage_group: existing.postage_group,
  });
  if (postage && (postage.postage !== existing.postage || postage.postage_group !== existing.postage_group)) {
    changes.push(change({
      id: `postage:${row.sku}`,
      sku: row.sku,
      category: row.sheet,
      kind: 'postage',
      productId: existing.id,
      included: false,
      review: true,
      before: { postage: existing.postage, postage_group: existing.postage_group },
      after: postage,
      warning: 'Postage is not assigned. The saved postage will stay unless you include this proposal.',
    }));
  }
}

function postageProposal(product) {
  const plan = resolvePostageAssignment(product);
  if (!plan.autoFilled) return null;
  return { postage: plan.postage, postage_group: plan.postage_group };
}

export function selectChanges(plan, included) {
  const decisions = included && typeof included === 'object' ? included : {};
  const selected = [];
  const byId = new Map(plan.changes.map((item) => [item.id, item]));
  const quantityIncluded = (sku) => {
    const item = byId.get(`quantity:${sku}`);
    if (!item) return true;
    return decisions[item.id] == null ? item.included : Boolean(decisions[item.id]);
  };

  for (const item of plan.changes) {
    let use = decisions[item.id] == null ? item.included : Boolean(decisions[item.id]);
    if (item.kind === 'ebay-update') {
      const statusChange = byId.get(`ebay-status:${item.sku}`);
      const includeStatus = !statusChange || (decisions[statusChange.id] == null ? statusChange.included : Boolean(decisions[statusChange.id]));
      const endsListed = statusChange
        ? (includeStatus ? statusChange.after.ebay_status === 'listed' : statusChange.before.on_ebay === 1)
        : true;
      use = quantityIncluded(item.sku) && endsListed;
    }
    if (item.kind === 'postage' && use) {
      const retail = byId.get(`retail:${item.sku}`);
      const create = byId.get(`create:${item.sku}`);
      const retailIncluded = !retail || (decisions[retail.id] == null ? retail.included : Boolean(decisions[retail.id]));
      const createIncluded = !create || (decisions[create.id] == null ? create.included : Boolean(decisions[create.id]));
      if (!retailIncluded || !createIncluded) use = false;
    }
    if (use) selected.push(item);
  }
  return selected;
}

export function stockTotals(products, selectedChanges) {
  const rows = new Map();
  for (const product of products.map(normaliseProduct)) {
    if (!inReconciliationScope(product.sku)) continue;
    rows.set(product.sku, {
      quantity: Number(product.quantity) || 0,
      retail: Number(product.retail) || 0,
    });
  }
  const before = totalOf(rows);
  const afterRows = new Map(rows);
  for (const item of selectedChanges) {
    if (item.kind === 'quantity') {
      const current = afterRows.get(item.sku) || { quantity: 0, retail: 0 };
      afterRows.set(item.sku, { ...current, quantity: item.after });
    } else if (item.kind === 'zero') {
      const current = afterRows.get(item.sku) || { quantity: 0, retail: 0 };
      afterRows.set(item.sku, { ...current, quantity: 0 });
    } else if (item.kind === 'retail') {
      const current = afterRows.get(item.sku) || { quantity: 0, retail: 0 };
      afterRows.set(item.sku, { ...current, retail: Number(item.after.retail) || 0 });
    } else if (item.kind === 'create') {
      afterRows.set(item.sku, {
        quantity: item.after.quantity,
        retail: Number(item.after.retail) || 0,
      });
    }
  }
  return { before: totalOf(rows), after: totalOf(afterRows) };
}

function totalOf(rows) {
  let units = 0;
  let retailValue = 0;
  for (const row of rows.values()) {
    units += Number(row.quantity) || 0;
    retailValue += (Number(row.quantity) || 0) * (Number(row.retail) || 0);
  }
  return { units, retailValue: Math.round(retailValue * 100) / 100 };
}

export function snapshotOf(product) {
  const row = normaliseProduct(product);
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    notes: row.notes,
    quantity: row.quantity,
    retail: row.retail,
    cost: row.cost,
    fees: row.fees,
    postage: row.postage,
    postage_group: row.postage_group,
    on_ebay: row.on_ebay,
    ebay_status: row.ebay_status,
    code: row.code,
  };
}

export const MASS_ZERO_COUNT = 50;
export const MASS_ZERO_RATIO = 0.1;

export function massZeroAssessment(baseline, plan, included) {
  const selected = selectChanges(plan, included || {});
  const rows = new Map();
  for (const product of (baseline || []).map(normaliseProduct)) {
    if (!product.sku || !inReconciliationScope(product.sku)) continue;
    rows.set(product.sku, product);
  }
  const positive = [...rows.values()].filter((row) => Number(row.quantity) > 0);
  const affected = [];
  for (const change of selected) {
    if (change.kind !== 'zero') continue;
    const quantity = Number(change.before?.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    const retail = Number(rows.get(change.sku)?.retail) || 0;
    affected.push({ sku: change.sku, quantity, retailValue: quantity * retail });
  }
  const count = affected.length;
  const units = affected.reduce((sum, item) => sum + item.quantity, 0);
  const retailValue = Math.round(affected.reduce((sum, item) => sum + item.retailValue, 0) * 100) / 100;
  const ratio = positive.length === 0 ? 0 : count / positive.length;
  const required = count >= MASS_ZERO_COUNT || (positive.length > 0 && ratio >= MASS_ZERO_RATIO);
  return {
    count,
    positiveProducts: positive.length,
    ratio,
    units,
    retailValue,
    required,
    phrase: `ZERO ${count} PRODUCTS`,
  };
}

export function massZeroPhraseAccepted(assessment, typed) {
  if (!assessment.required) return true;
  return typed === assessment.phrase;
}
