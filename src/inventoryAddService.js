// Inventory Add transaction. Callers must pass a query function bound to one
// open transaction. A lookup or eBay-queue failure throws, so the caller rolls
// back the quantity change and the submission row together.

import crypto from 'node:crypto';
import { canonicalNotesIdentity, notesForStorage } from './categorySIdentity.js';
import { RETIRED_CATEGORY_C_ERROR, retiredCAddSmartError } from './retiredCategoryC.js';
import { productIsAlreadyListed, recordListedQuantityIncreasePG } from './ebayQuantityUpdates.js';
import {
  adjustQtyPG,
  applyProductEbayStatusPG,
  createProductPG,
  getNextSkuForCategoryPG,
} from './pgProducts.js';
import {
  categoryPrefix,
  classifyInventoryAdd,
  inventoryAddFingerprint,
  inventoryAddLockKeys,
  normalizedMatchText,
  partTokensInText,
  relateInventoryAddProduct,
} from './inventoryAddMatching.js';
import {
  FIND_INVENTORY_ADD_CANDIDATES_SQL,
  INSERT_INVENTORY_ADD_SUBMISSION_SQL,
  LOCK_INVENTORY_ADD_SUBMISSION_SQL,
  SAVE_INVENTORY_ADD_SUBMISSION_SQL,
} from './inventoryAddSubmissions.js';

const SUBMISSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class InventoryAddError extends Error {
  constructor(statusCode, publicMessage) {
    super(publicMessage);
    this.statusCode = statusCode;
    this.publicMessage = publicMessage;
  }
}

async function setEbayStatus(productId, status, exec) {
  return applyProductEbayStatusPG(productId, { ebay_status: status }, exec);
}

function cleanOptional(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

export function parseInventoryAddRequest(body) {
  const source = body || {};
  const addSmartCError = retiredCAddSmartError(source.category);
  if (addSmartCError) {
    return { ok: false, status: 400, error: RETIRED_CATEGORY_C_ERROR };
  }

  const prefix = categoryPrefix(source.category);
  if (prefix.startsWith('C')) {
    return { ok: false, status: 400, error: RETIRED_CATEGORY_C_ERROR };
  }
  if (!/^[A-Z]$/.test(prefix)) {
    return { ok: false, status: 400, error: 'category is required for new items' };
  }

  const code = source.code == null ? '' : String(source.code).trim();
  if (!code) return { ok: false, status: 400, error: 'part number (code) is required' };

  const quantity = Number(source.quantity) || 0;
  if (quantity <= 0) return { ok: false, status: 400, error: 'quantity must be > 0' };

  const submissionId = String(source.submission_id || '').trim();
  if (!SUBMISSION_ID_RE.test(submissionId)) {
    return { ok: false, status: 400, error: 'submission_id is required' };
  }

  const pickId = source.pick_id == null || source.pick_id === '' ? null : Number(source.pick_id);
  if (pickId != null && (!Number.isInteger(pickId) || pickId <= 0)) {
    return { ok: false, status: 400, error: 'pick_id not in candidates' };
  }

  return {
    ok: true,
    value: {
      submissionId,
      prefix,
      code,
      codeNorm: code.toUpperCase(),
      name: source.name == null ? '' : String(source.name),
      quantity,
      notes: source.notes == null ? null : source.notes,
      onEbay: Boolean(source.onEbay),
      cost: source.cost ?? 0,
      retail: source.retail ?? 0,
      fees: source.fees ?? 0,
      postage: source.postage ?? 0,
      battery_health: cleanOptional(source.battery_health),
      server_cpu_1: source.server_cpu_1 || null,
      server_cpu_2: source.server_cpu_2 || null,
      server_ram: source.server_ram || null,
      server_hdd: source.server_hdd || null,
      pickId,
      createSeparate: source.create_separate === true,
      confirmationNonce:
        source.confirmation_nonce == null ? '' : String(source.confirmation_nonce),
    },
  };
}

async function findInventoryAddCandidates(queryFn, input) {
  try {
    const typedNorm = normalizedMatchText(input.code);
    const tokens = partTokensInText(input.code);
    const { rows } = await queryFn(FIND_INVENTORY_ADD_CANDIDATES_SQL, [
      input.prefix,
      typedNorm,
      tokens,
    ]);
    return rows;
  } catch {
    throw new InventoryAddError(500, 'Product matching could not be completed');
  }
}

async function acquireInventoryAddLocks(queryFn, keys) {
  for (const key of keys) {
    await queryFn(`SELECT pg_advisory_xact_lock(hashtext('inventory-add'), hashtext($1))`, [key]);
  }
}

function exactIdsFrom(plan) {
  return (plan.candidates || [])
    .filter((candidate) => candidate.match_class === 'exact')
    .map((candidate) => Number(candidate.id));
}

function confirmationBody(plan, input, extra = {}) {
  const candidates = plan.candidates || [];
  return {
    error: extra.exact_appeared
      ? 'An exact match appeared while this add was waiting. Choose again.'
      : candidates.length
        ? 'Choose the existing product or create a separate one.'
        : 'No matching product remains. Create a separate product or cancel.',
    confirmation_required: true,
    submission_id: input.submissionId,
    confirmation_nonce: extra.confirmation_nonce || crypto.randomUUID(),
    candidates,
    shown_exact_ids: exactIdsFrom(plan),
    ...extra,
  };
}

function storedCandidateIds(submission) {
  const candidates = submission?.response_body?.candidates;
  if (!Array.isArray(candidates)) return [];
  return candidates
    .map((candidate) => Number(candidate.id))
    .filter((id) => Number.isInteger(id) && id > 0);
}

function storedNonce(submission) {
  const nonce = submission?.response_body?.confirmation_nonce;
  return typeof nonce === 'string' ? nonce : '';
}

function replayStoredConfirmation(submission) {
  return {
    status: 409,
    body: {
      ...(submission.response_body || {}),
      confirmation_required: true,
      submission_id: submission.submission_id,
    },
  };
}

async function saveSubmission(queryFn, submissionId, state, status, body) {
  await queryFn(SAVE_INVENTORY_ADD_SUBMISSION_SQL, [
    submissionId,
    state,
    status,
    JSON.stringify(body),
  ]);
}

async function incrementExisting(queryFn, input, productId) {
  const exec = queryFn;
  const { rows: lockedRows } = await exec(
    'SELECT * FROM products WHERE id = $1 FOR UPDATE',
    [productId]
  );
  const existing = lockedRows[0];
  if (!existing) {
    throw new InventoryAddError(409, 'The selected product no longer matches');
  }
  const notesIdentity =
    input.prefix === 'S' ? canonicalNotesIdentity(input.notes).identity : '';
  const stillEligible = relateInventoryAddProduct(existing, {
    category: input.prefix,
    typedNorm: normalizedMatchText(input.code),
    typedRaw: input.code,
    notesIdentity,
  });
  if (!stillEligible) {
    throw new InventoryAddError(409, 'The selected product no longer matches');
  }

  const oldQty = Number(existing.quantity) || 0;
  const updated = await adjustQtyPG(existing.id, input.quantity, exec);
  if (!updated) throw new InventoryAddError(409, 'The selected product no longer matches');
  const newQty = Number(updated.quantity) || 0;

  if (oldQty === 0 && newQty > 0) {
    await setEbayStatus(existing.id, 'ready_to_list', exec);
  }

  await recordListedQuantityIncreasePG(
    {
      sku: existing.sku,
      code: existing.code || input.codeNorm,
      oldQty,
      newQty,
      listed: productIsAlreadyListed(existing),
      note: input.notes || null,
    },
    exec
  );

  return {
    status: 200,
    body: {
      message: `UPDATED: SKU ${existing.sku} (qty ${oldQty} → ${newQty}) ✅`,
      action: 'increment',
      submission_id: input.submissionId,
      sku: existing.sku,
    },
  };
}

async function createSeparateProduct(queryFn, input, notes) {
  const newSku = await getNextSkuForCategoryPG(input.prefix, queryFn);
  const created = await createProductPG(
    {
      sku: newSku,
      code: input.codeNorm,
      name: input.name || input.codeNorm,
      notes,
      on_ebay: input.onEbay ? 1 : 0,
      cost: input.cost,
      retail: input.retail,
      fees: input.fees,
      postage: input.postage,
      quantity: input.quantity,
      battery_health: input.battery_health,
      server_cpu_1: input.server_cpu_1,
      server_cpu_2: input.server_cpu_2,
      server_ram: input.server_ram,
      server_hdd: input.server_hdd,
    },
    queryFn
  );
  return {
    status: 200,
    body: {
      message: `CREATED: New SKU ${created.sku} (qty ${created.quantity}) ✅ label the item`,
      action: 'create',
      submission_id: input.submissionId,
      sku: created.sku,
    },
  };
}

function offeredCandidates(plan) {
  if (plan.kind === 'confirm') return plan.candidates || [];
  if (plan.kind === 'increment' && plan.product) {
    return (plan.candidates || []).filter((candidate) => Number(candidate.id) === Number(plan.product.id));
  }
  return [];
}

function notesForCreate(input) {
  return input.prefix === 'S' ? notesForStorage(input.notes) : input.notes;
}

export async function performInventoryAdd(queryFn, input) {
  if (retiredCAddSmartError(input.prefix) || input.prefix.startsWith('C')) {
    throw new InventoryAddError(400, RETIRED_CATEGORY_C_ERROR);
  }

  const fingerprint = inventoryAddFingerprint(input);
  await queryFn(INSERT_INVENTORY_ADD_SUBMISSION_SQL, [input.submissionId, fingerprint]);
  const locked = await queryFn(LOCK_INVENTORY_ADD_SUBMISSION_SQL, [input.submissionId]);
  const submission = locked.rows[0];
  if (!submission) throw new InventoryAddError(500, 'Failed to add product');
  if (submission.fingerprint !== fingerprint) {
    throw new InventoryAddError(409, 'This submission was already used for a different Inventory Add');
  }
  if (submission.state === 'completed') {
    return { status: Number(submission.response_status), body: submission.response_body };
  }

  if (input.prefix === 'S') {
    const notesCheck = canonicalNotesIdentity(input.notes);
    if (!notesCheck.ok) throw new InventoryAddError(400, notesCheck.error);
  }

  let matches = [];
  if (input.prefix !== 'E') {
    matches = await findInventoryAddCandidates(queryFn, input);
  }

  const lockKeys = inventoryAddLockKeys({
    prefix: input.prefix,
    code: input.code,
    matches,
  });
  await acquireInventoryAddLocks(queryFn, lockKeys);

  if (input.prefix !== 'E') {
    matches = await findInventoryAddCandidates(queryFn, input);
  }

  const plan = classifyInventoryAdd({
    prefix: input.prefix,
    code: input.code,
    notes: input.notes,
    matches,
    quantity: input.quantity,
  });
  if (plan.kind === 'invalid_notes' || plan.kind === 'invalid_code') {
    throw new InventoryAddError(400, plan.error);
  }
  if (plan.kind === 'retired_c') {
    throw new InventoryAddError(400, RETIRED_CATEGORY_C_ERROR);
  }

  const alreadyAsked = Number(submission.response_status) === 409;
  const shownExactIds = Array.isArray(submission.response_body?.shown_exact_ids)
    ? submission.response_body.shown_exact_ids.map(Number)
    : null;

  if (input.pickId) {
    const offered = offeredCandidates(plan);
    const chosen = offered.find((candidate) => Number(candidate.id) === input.pickId);
    const wasOffered = storedCandidateIds(submission).includes(input.pickId);
    const nonceMatches = alreadyAsked && input.confirmationNonce === storedNonce(submission);
    if (!nonceMatches) {
      if (!alreadyAsked) {
        const body = confirmationBody(
          plan.kind === 'confirm' ? plan : { candidates: offered },
          input
        );
        await saveSubmission(queryFn, input.submissionId, 'pending', 409, body);
        return { status: 409, body };
      }
      return replayStoredConfirmation(submission);
    }
    if (!wasOffered || !chosen) {
      const body = confirmationBody(
        plan.kind === 'confirm' ? plan : { candidates: offered },
        input
      );
      await saveSubmission(queryFn, input.submissionId, 'pending', 409, body);
      return { status: 409, body };
    }
    const result = await incrementExisting(queryFn, input, chosen.id);
    await saveSubmission(queryFn, input.submissionId, 'completed', result.status, result.body);
    return result;
  }

  if (input.createSeparate) {
    const currentExactIds = exactIdsFrom(plan);
    const visible = plan.candidates || [];
    if (!alreadyAsked && visible.length > 0) {
      const body = confirmationBody({ candidates: visible }, input);
      await saveSubmission(queryFn, input.submissionId, 'pending', 409, body);
      return { status: 409, body };
    }
    if (alreadyAsked && input.confirmationNonce !== storedNonce(submission)) {
      return replayStoredConfirmation(submission);
    }
    const shown = new Set(shownExactIds || []);
    const unseen = currentExactIds.filter((id) => !shown.has(id));
    if (unseen.length > 0) {
      const body = confirmationBody({ candidates: visible }, input, {
        exact_appeared: true,
        shown_exact_ids: currentExactIds,
      });
      await saveSubmission(queryFn, input.submissionId, 'pending', 409, body);
      return { status: 409, body };
    }
    const result = await createSeparateProduct(queryFn, input, notesForCreate(input));
    await saveSubmission(queryFn, input.submissionId, 'completed', result.status, result.body);
    return result;
  }

  if (alreadyAsked) {
    const body = confirmationBody(
      plan.kind === 'confirm' ? plan : { candidates: plan.candidates || [] },
      input
    );
    await saveSubmission(queryFn, input.submissionId, 'pending', 409, body);
    return { status: 409, body };
  }

  if (plan.kind === 'increment') {
    const result = await incrementExisting(queryFn, input, plan.product.id);
    await saveSubmission(queryFn, input.submissionId, 'completed', result.status, result.body);
    return result;
  }

  if (plan.kind === 'confirm') {
    const body = confirmationBody(plan, input);
    await saveSubmission(queryFn, input.submissionId, 'pending', 409, body);
    return { status: 409, body };
  }

  const result = await createSeparateProduct(queryFn, input, notesForCreate(input));
  await saveSubmission(queryFn, input.submissionId, 'completed', result.status, result.body);
  return result;
}
