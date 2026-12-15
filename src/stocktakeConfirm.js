import { randomUUID } from 'node:crypto';
import { applyStocktake, stocktakeError } from './stocktakeApply.js';
import { massZeroAssessment, massZeroPhraseAccepted, stockTotals } from './stocktakePlan.js';
import { STOCKTAKE_CATEGORIES } from './stocktakeWorkbook.js';
import {
  GET_RECONCILIATION_SQL,
  INSERT_PREVIEW_SQL,
  INSERT_RECONCILIATION_SQL,
  LIST_RECONCILIATIONS_SQL,
  LOCK_PREVIEW_SQL,
  LOCK_PRODUCTS_FOR_RECONCILIATION_SQL,
  MARK_PREVIEW_APPLIED_SQL,
  SELECT_BACKUP_SQL,
  SELECT_DATABASE_NAME_SQL,
} from './stocktakeSchema.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asObject(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'string') return JSON.parse(value);
  return value;
}

function json(value) {
  return JSON.stringify(value);
}

export function assertIncludedIds(plan, included) {
  if (included == null) return;
  if (typeof included !== 'object' || Array.isArray(included)) {
    throw stocktakeError(400, 'The confirmation contains a change that was not proposed.');
  }
  const valid = new Set((plan.changes || []).map((item) => item.id));
  for (const [key, value] of Object.entries(included)) {
    if (!valid.has(key) || typeof value !== 'boolean') {
      throw stocktakeError(400, 'The confirmation contains a change that was not proposed.');
    }
  }
}

export function safeWorkbookFilename(name) {
  const base = String(name || 'workbook.xlsx').split(/[/\\]/).pop().replace(/[\r\n\0]/g, '').trim();
  const limited = base.slice(0, 200);
  return limited || 'workbook.xlsx';
}

export async function insertStocktakePreview(query, record) {
  const id = randomUUID();
  const { rows } = await query(INSERT_PREVIEW_SQL, [
    id,
    record.username,
    safeWorkbookFilename(record.filename),
    record.checksum,
    json(record.plan),
    json(record.snapshots),
    json(record.baseline),
  ]);
  return rows[0];
}

export async function verifyStoredBackup(client, backupId, previewCreatedAt) {
  const id = Number(backupId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw stocktakeError(400, 'A stored backup reference is required. Nothing was saved.');
  }
  const { rows } = await client.query(SELECT_BACKUP_SQL, [id]);
  const backup = rows[0];
  if (!backup) {
    throw stocktakeError(400, 'No stored backup matches that reference. Nothing was saved.');
  }
  if (Number(backup.size_bytes) <= 0) {
    throw stocktakeError(400, 'The stored backup is empty. Nothing was saved.');
  }
  const backupTime = new Date(backup.created_at).getTime();
  const previewTime = new Date(previewCreatedAt).getTime();
  if (!Number.isFinite(backupTime) || !Number.isFinite(previewTime) || backupTime < previewTime) {
    throw stocktakeError(400, 'The stored backup was created before this preview. Create a new server backup and try again. Nothing was saved.');
  }
  return backup;
}

export function buildReconciliationAudit({
  id,
  preview,
  username,
  backup,
  databaseName,
  applied,
  excluded,
  totals,
}) {
  return {
    id,
    filename: preview.filename,
    workbook_checksum: preview.workbook_checksum,
    username,
    scope: {
      categories: STOCKTAKE_CATEGORIES,
      excludedCategories: ['C'],
      productIds: Object.keys(preview.snapshots || {}),
    },
    applied_changes: applied,
    excluded_changes: excluded,
    created_products: applied.filter((change) => change.kind === 'create'),
    zeroed_products: applied.filter((change) => change.kind === 'zero'),
    financial_changes: applied.filter((change) => change.kind === 'retail'),
    ebay_changes: applied.filter((change) => (
      change.kind === 'ebay-status' || change.kind === 'ebay-update' || change.kind === 'ebay-review'
    )),
    totals_before: totals.before,
    totals_after: totals.after,
    backup_id: Number(backup.id),
    backup_filename: backup.filename,
    backup_created_at: backup.created_at,
    database_name: databaseName,
    result: {
      ok: true,
      appliedCount: applied.length,
      excludedCount: excluded.length,
    },
  };
}

export async function confirmStocktake(client, input) {
  const previewId = String(input.previewId || '');
  if (!UUID_RE.test(previewId)) {
    throw stocktakeError(409, 'This preview has expired. Upload the workbook again. Nothing was saved.');
  }

  const { rows } = await client.query(LOCK_PREVIEW_SQL, [previewId]);
  const row = rows[0];
  if (!row) {
    throw stocktakeError(409, 'This preview has expired. Upload the workbook again. Nothing was saved.');
  }
  if (row.username !== input.username) {
    throw stocktakeError(403, 'This preview belongs to a different user. Nothing was saved.');
  }
  if (row.expired === true) {
    throw stocktakeError(409, 'This preview has expired. Upload the workbook again. Nothing was saved.');
  }
  if (row.status !== 'pending') {
    throw stocktakeError(409, 'This reconciliation has already been applied. Nothing was saved.');
  }

  const preview = {
    ...row,
    plan: asObject(row.plan, {}),
    snapshots: asObject(row.snapshots, {}),
    baseline: asObject(row.baseline, []),
  };
  if (preview.plan.errors?.length) {
    throw stocktakeError(400, 'The workbook has validation errors. Nothing was saved.');
  }

  assertIncludedIds(preview.plan, input.included);
  if (preview.plan.coverage?.low && input.acknowledgeLowCoverage !== true) {
    throw stocktakeError(400, 'The workbook covers fewer than 80% of the named products in scope. Confirm that this is expected before saving.');
  }
  const assessment = massZeroAssessment(preview.baseline, preview.plan, input.included || {});
  if (!massZeroPhraseAccepted(assessment, input.massZeroConfirmation)) {
    throw stocktakeError(400, 'Type the mass-zero confirmation phrase exactly. Nothing was saved.');
  }

  const backup = await verifyStoredBackup(client, input.backupId, preview.created_at);
  await client.query(LOCK_PRODUCTS_FOR_RECONCILIATION_SQL);
  const report = await applyStocktake(client, preview, input.included || {});
  const database = await client.query(SELECT_DATABASE_NAME_SQL);
  const databaseName = database.rows[0] && database.rows[0].name ? String(database.rows[0].name) : '';
  if (!databaseName) throw stocktakeError(500, 'Stocktake reconciliation failed. Nothing was saved.');

  const totals = stockTotals(preview.baseline, report.selected);
  const audit = buildReconciliationAudit({
    id: randomUUID(),
    preview,
    username: input.username,
    backup,
    databaseName,
    applied: report.applied,
    excluded: report.excluded,
    totals,
  });
  const inserted = await client.query(INSERT_RECONCILIATION_SQL, [
    audit.id,
    audit.filename,
    audit.workbook_checksum,
    audit.username,
    json(audit.scope),
    json(audit.applied_changes),
    json(audit.excluded_changes),
    json(audit.created_products),
    json(audit.zeroed_products),
    json(audit.financial_changes),
    json(audit.ebay_changes),
    json(audit.totals_before),
    json(audit.totals_after),
    audit.backup_id,
    audit.backup_filename,
    audit.backup_created_at,
    audit.database_name,
    json(audit.result),
  ]);
  if (!inserted.rows[0]) throw stocktakeError(500, 'Stocktake reconciliation failed. Nothing was saved.');

  const marked = await client.query(MARK_PREVIEW_APPLIED_SQL, [preview.id, audit.id]);
  if (!marked.rows[0]) {
    throw stocktakeError(409, 'This reconciliation has already been applied. Nothing was saved.');
  }

  return {
    reconciliationId: inserted.rows[0].id,
    createdAt: inserted.rows[0].created_at,
    audit: { ...audit, created_at: inserted.rows[0].created_at },
    report,
    totals,
    massZero: assessment,
  };
}

export async function listReconciliations(query, username) {
  const { rows } = await query(LIST_RECONCILIATIONS_SQL, [username]);
  return rows;
}

export async function getReconciliation(query, username, id) {
  if (!UUID_RE.test(String(id || ''))) return null;
  const { rows } = await query(GET_RECONCILIATION_SQL, [id, username]);
  return rows[0] || null;
}
