// Inventory Add matching. Comparison only. No database access.
// Exact full-name equality stays eligible for an increment.
// Part-number length and digit rules apply only when a part number is
// extracted from a longer description.

import {
  PART_NUMBER_REQUIRED_ERROR,
  canonicalNotesIdentity,
  canonicalPartNumber,
  notesForStorage,
  stripIdentityEdges,
} from './categorySIdentity.js';

export const PART_TOKEN_MIN_LENGTH = 6;

export const MATCH_REASONS = {
  exact_part: 'The part number matches.',
  exact_name: 'The full name matches.',
  extra_words:
    'The part number is inside a longer description, so the extra wording needs a choice.',
  blank_notes: 'The part number matches, and only one side has notes.',
  conflicting_code: 'The name matches, but the saved part number is different.',
};

export function normalizedMatchText(value) {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function categoryPrefix(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase();
}

export function skuPrefix(sku) {
  return stripIdentityEdges(String(sku ?? '')).toUpperCase().charAt(0);
}

export function isBlankStoredCode(code) {
  return canonicalPartNumber(code) == null;
}

export function isPartNumberToken(value) {
  const original = stripIdentityEdges(String(value ?? ''));
  if (!original || /\s/.test(original)) return false;
  const norm = canonicalPartNumber(original);
  if (!norm || norm.length < PART_TOKEN_MIN_LENGTH || !/\d/.test(norm)) return false;
  return true;
}

export function partTokensInText(value) {
  const text = stripIdentityEdges(String(value ?? ''));
  if (!text) return [];
  const tokens = [];
  for (const chunk of text.split(/\s+/)) {
    if (isPartNumberToken(chunk)) tokens.push(canonicalPartNumber(chunk));
  }
  return [...new Set(tokens)];
}

function notesRelation(category, notesIdentity, row) {
  if (category !== 'S') return 'same';
  const stored = canonicalNotesIdentity(row?.notes == null ? null : row.notes);
  if (!stored.ok) return 'reject';
  if (stored.identity === notesIdentity) return 'same';
  const storedBlank = stored.identity === '';
  const typedBlank = notesIdentity === '';
  if (storedBlank !== typedBlank) return 'one_blank';
  return 'different';
}

function storedPartTokens(row) {
  if (isBlankStoredCode(row?.code)) return partTokensInText(row?.name);
  return partTokensInText(row?.code);
}

export function relateInventoryAddProduct(row, { category, typedNorm, typedRaw, notesIdentity }) {
  if (skuPrefix(row?.sku) !== category) return null;
  const notesRel = notesRelation(category, notesIdentity, row);
  if (notesRel === 'reject' || notesRel === 'different') return null;

  const codeIdentity = canonicalPartNumber(row?.code);
  const nameNorm = normalizedMatchText(row?.name);
  const codeBlank = codeIdentity == null;
  const partExact = codeIdentity != null && codeIdentity === typedNorm;
  const fullNameExact = codeBlank && nameNorm !== '' && nameNorm === typedNorm;

  if (notesRel === 'same' && partExact) {
    return { matchClass: 'exact', reason: MATCH_REASONS.exact_part };
  }
  if (notesRel === 'same' && fullNameExact) {
    return { matchClass: 'exact', reason: MATCH_REASONS.exact_name };
  }
  if (!codeBlank && nameNorm !== '' && nameNorm === typedNorm && codeIdentity !== typedNorm) {
    return { matchClass: 'possible', reason: MATCH_REASONS.conflicting_code };
  }
  if (notesRel === 'one_blank' && (partExact || fullNameExact)) {
    return { matchClass: 'possible', reason: MATCH_REASONS.blank_notes };
  }

  const shared = partTokensInText(typedRaw).filter((token) => storedPartTokens(row).includes(token));
  if (!shared.length) return null;
  if (notesRel === 'one_blank') {
    return { matchClass: 'possible', reason: MATCH_REASONS.blank_notes };
  }
  return { matchClass: 'possible', reason: MATCH_REASONS.extra_words };
}

export function effectivePartNumber(row) {
  const stored = stripIdentityEdges(String(row?.code ?? ''));
  if (!isBlankStoredCode(row?.code)) return stored;
  const text = stripIdentityEdges(String(row?.name ?? ''));
  if (!text) return '';
  return text
    .split(/\s+/)
    .filter((chunk) => isPartNumberToken(chunk))
    .join(' ');
}

function candidateFrom(row, relation, quantityDelta) {
  const quantity = Number(row?.quantity) || 0;
  return {
    id: row.id,
    sku: row.sku,
    name: row.name ?? '',
    code: row.code ?? '',
    part_number: effectivePartNumber(row),
    notes: row.notes ?? null,
    quantity,
    quantity_after: quantity + quantityDelta,
    retail: row.retail ?? null,
    match_class: relation.matchClass,
    reason: relation.reason,
  };
}

export function classifyInventoryAdd({
  prefix,
  code,
  notes = null,
  matches = [],
  quantity = 1,
} = {}) {
  const category = categoryPrefix(prefix);
  if (category.startsWith('C')) return { kind: 'retired_c' };
  if (category === 'E') {
    return { kind: 'create', notes };
  }

  const notesResult = category === 'S' ? canonicalNotesIdentity(notes) : { ok: true, identity: '' };
  if (!notesResult.ok) return { kind: 'invalid_notes', error: notesResult.error };

  const typedNorm = normalizedMatchText(code);
  if (!typedNorm) return { kind: 'invalid_code', error: PART_NUMBER_REQUIRED_ERROR };

  const quantityDelta = Number(quantity) || 0;
  const evaluated = [];
  for (const row of Array.isArray(matches) ? matches : []) {
    const relation = relateInventoryAddProduct(row, {
      category,
      typedNorm,
      typedRaw: code,
      notesIdentity: notesResult.identity,
    });
    if (relation) evaluated.push({ row, relation });
  }

  const exacts = evaluated.filter((item) => item.relation.matchClass === 'exact');
  if (exacts.length === 1) {
    return {
      kind: 'increment',
      product: exacts[0].row,
      candidates: evaluated.map((item) => candidateFrom(item.row, item.relation, quantityDelta)),
    };
  }

  if (exacts.length > 1 || evaluated.length > 0) {
    return {
      kind: 'confirm',
      candidates: evaluated.map((item) => candidateFrom(item.row, item.relation, quantityDelta)),
    };
  }

  return {
    kind: 'create',
    notes: category === 'S' ? notesForStorage(notes) : notes,
  };
}

export function inventoryAddLockKeys({ prefix, code, matches = [] } = {}) {
  const category = categoryPrefix(prefix);
  const keys = new Set();
  const typedNorm = normalizedMatchText(code);
  if (typedNorm) keys.add(`cat:${category}|text:${typedNorm}`);
  for (const token of partTokensInText(code)) keys.add(`cat:${category}|part:${token}`);

  for (const row of matches) {
    if (skuPrefix(row?.sku) !== category) continue;
    const codeIdentity = canonicalPartNumber(row?.code);
    if (codeIdentity) keys.add(`cat:${category}|part:${codeIdentity}`);
    const tokenSource = isBlankStoredCode(row?.code) ? row?.name : row?.code;
    for (const token of partTokensInText(tokenSource)) {
      keys.add(`cat:${category}|part:${token}`);
    }
    if (isBlankStoredCode(row?.code)) {
      const nameNorm = normalizedMatchText(row?.name);
      if (nameNorm) keys.add(`cat:${category}|text:${nameNorm}`);
    }
    if (row?.id != null) keys.add(`cat:${category}|id:${row.id}`);
  }

  keys.add(`cat:${category}|sku-alloc`);
  return [...keys].sort();
}

export function inventoryAddFingerprint({
  prefix,
  code,
  notes = null,
  quantity = 0,
  cost = 0,
  retail = 0,
  fees = 0,
  postage = 0,
  onEbay = false,
  battery_health = null,
  server_cpu_1 = null,
  server_cpu_2 = null,
  server_ram = null,
  server_hdd = null,
} = {}) {
  const category = categoryPrefix(prefix);
  const notesIdentity =
    category === 'S'
      ? canonicalNotesIdentity(notes).identity
      : notes == null
        ? ''
        : stripIdentityEdges(String(notes));
  return JSON.stringify({
    battery_health: battery_health == null ? null : String(battery_health),
    category,
    code: String(code ?? '').trim().toUpperCase(),
    cost: Number(cost) || 0,
    fees: Number(fees) || 0,
    notes: notesIdentity,
    onEbay: Boolean(onEbay),
    postage: Number(postage) || 0,
    quantity: Number(quantity) || 0,
    retail: Number(retail) || 0,
    server_cpu_1: server_cpu_1 || null,
    server_cpu_2: server_cpu_2 || null,
    server_hdd: server_hdd || null,
    server_ram: server_ram || null,
  });
}
