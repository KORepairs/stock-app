// Stocktake preview and audit tables. Not executed on application startup.

export const STOCKTAKE_RECONCILIATIONS_TABLE = 'stocktake_reconciliations';
export const STOCKTAKE_PREVIEWS_TABLE = 'stocktake_previews';

export const STOCKTAKE_RECONCILIATION_COLUMNS = [
  'id',
  'filename',
  'workbook_checksum',
  'username',
  'created_at',
  'scope',
  'applied_changes',
  'excluded_changes',
  'created_products',
  'zeroed_products',
  'financial_changes',
  'ebay_changes',
  'totals_before',
  'totals_after',
  'backup_id',
  'backup_filename',
  'backup_created_at',
  'database_name',
  'result',
];

export const STOCKTAKE_PREVIEW_COLUMNS = [
  'id',
  'username',
  'filename',
  'workbook_checksum',
  'created_at',
  'expires_at',
  'status',
  'plan',
  'snapshots',
  'baseline',
  'reconciliation_id',
];

const RECONCILIATION_TABLE_SQL = `
  id UUID PRIMARY KEY,
  filename TEXT NOT NULL,
  workbook_checksum TEXT NOT NULL,
  username TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  scope JSONB NOT NULL,
  applied_changes JSONB NOT NULL,
  excluded_changes JSONB NOT NULL,
  created_products JSONB NOT NULL,
  zeroed_products JSONB NOT NULL,
  financial_changes JSONB NOT NULL,
  ebay_changes JSONB NOT NULL,
  totals_before JSONB NOT NULL,
  totals_after JSONB NOT NULL,
  backup_id INTEGER NOT NULL REFERENCES backup_files(id),
  backup_filename TEXT NOT NULL,
  backup_created_at TIMESTAMPTZ NOT NULL,
  database_name TEXT NOT NULL,
  result JSONB NOT NULL
`;

const PREVIEW_TABLE_SQL = `
  id UUID PRIMARY KEY,
  username TEXT NOT NULL,
  filename TEXT NOT NULL,
  workbook_checksum TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'applied')),
  plan JSONB NOT NULL,
  snapshots JSONB NOT NULL,
  baseline JSONB NOT NULL,
  reconciliation_id UUID REFERENCES stocktake_reconciliations(id)
`;

export const CREATE_STOCKTAKE_RECONCILIATIONS_SQL =
  `CREATE TABLE stocktake_reconciliations (${RECONCILIATION_TABLE_SQL})`;

export const CREATE_STOCKTAKE_PREVIEWS_SQL =
  `CREATE TABLE stocktake_previews (${PREVIEW_TABLE_SQL})`;

export const CREATE_STOCKTAKE_RECONCILIATIONS_IF_NOT_EXISTS_SQL =
  `CREATE TABLE IF NOT EXISTS stocktake_reconciliations (${RECONCILIATION_TABLE_SQL})`;

export const CREATE_STOCKTAKE_PREVIEWS_IF_NOT_EXISTS_SQL =
  `CREATE TABLE IF NOT EXISTS stocktake_previews (${PREVIEW_TABLE_SQL})`;

export const CREATE_STOCKTAKE_RECONCILIATIONS_INDEX_SQL =
  `CREATE INDEX IF NOT EXISTS stocktake_reconciliations_username_created_idx
     ON stocktake_reconciliations (username, created_at DESC)`;

export const CREATE_STOCKTAKE_PREVIEWS_INDEX_SQL =
  `CREATE INDEX IF NOT EXISTS stocktake_previews_username_created_idx
     ON stocktake_previews (username, created_at DESC)`;

export const STOCKTAKE_MIGRATION_STATEMENTS = [
  CREATE_STOCKTAKE_RECONCILIATIONS_IF_NOT_EXISTS_SQL,
  CREATE_STOCKTAKE_PREVIEWS_IF_NOT_EXISTS_SQL,
  CREATE_STOCKTAKE_RECONCILIATIONS_INDEX_SQL,
  CREATE_STOCKTAKE_PREVIEWS_INDEX_SQL,
];

export const LOCK_PRODUCTS_FOR_RECONCILIATION_SQL =
  'LOCK TABLE products IN SHARE ROW EXCLUSIVE MODE';

export const LOCK_PREVIEW_SQL = `
  SELECT id, username, filename, workbook_checksum, created_at, expires_at, status,
         plan, snapshots, baseline,
         (expires_at <= NOW()) AS expired
    FROM stocktake_previews
   WHERE id = $1
     FOR UPDATE
`;

export const INSERT_PREVIEW_SQL = `
  INSERT INTO stocktake_previews
    (id, username, filename, workbook_checksum, expires_at, status, plan, snapshots, baseline)
  VALUES
    ($1, $2, $3, $4, NOW() + INTERVAL '2 hours', 'pending', $5::jsonb, $6::jsonb, $7::jsonb)
  RETURNING id, created_at, expires_at
`;

export const MARK_PREVIEW_APPLIED_SQL = `
  UPDATE stocktake_previews
     SET status = 'applied',
         reconciliation_id = $2
   WHERE id = $1
     AND status = 'pending'
  RETURNING id
`;

export const SELECT_BACKUP_SQL = `
  SELECT id, filename, created_at, octet_length(file_data) AS size_bytes
    FROM backup_files
   WHERE id = $1
`;

export const SELECT_DATABASE_NAME_SQL = 'SELECT current_database() AS name';

export const INSERT_RECONCILIATION_SQL = `
  INSERT INTO stocktake_reconciliations (
    id, filename, workbook_checksum, username, created_at, scope,
    applied_changes, excluded_changes, created_products, zeroed_products,
    financial_changes, ebay_changes, totals_before, totals_after,
    backup_id, backup_filename, backup_created_at, database_name, result
  ) VALUES (
    $1, $2, $3, $4, NOW(), $5::jsonb,
    $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb,
    $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb,
    $14, $15, $16, $17, $18::jsonb
  )
  RETURNING id, created_at
`;

export const LIST_RECONCILIATIONS_SQL = `
  SELECT id, filename, username, created_at, workbook_checksum,
         backup_id, backup_filename, totals_before, totals_after, result
    FROM stocktake_reconciliations
   WHERE username = $1
   ORDER BY created_at DESC
   LIMIT 100
`;

export const GET_RECONCILIATION_SQL = `
  SELECT id, filename, workbook_checksum, username, created_at, scope,
         applied_changes, excluded_changes, created_products, zeroed_products,
         financial_changes, ebay_changes, totals_before, totals_after,
         backup_id, backup_filename, backup_created_at, database_name, result
    FROM stocktake_reconciliations
   WHERE id = $1
     AND username = $2
`;
