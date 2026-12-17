// Additive Inventory Add idempotency table.
// Application startup only checks that the table exists. It does not create it.

export const INVENTORY_ADD_SUBMISSIONS_TABLE = 'inventory_add_submissions';

export const INVENTORY_ADD_SUBMISSION_COLUMNS = [
  'submission_id',
  'fingerprint',
  'state',
  'response_status',
  'response_body',
  'created_at',
  'completed_at',
];

export const CREATE_INVENTORY_ADD_SUBMISSIONS_SQL = `
CREATE TABLE IF NOT EXISTS inventory_add_submissions (
  submission_id UUID PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed')),
  response_status INTEGER NOT NULL,
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
)`;

export const INSERT_INVENTORY_ADD_SUBMISSION_SQL = `
INSERT INTO inventory_add_submissions (
  submission_id, fingerprint, state, response_status, response_body
) VALUES ($1, $2, 'pending', 0, '{}'::jsonb)
ON CONFLICT (submission_id) DO NOTHING
`;

export const LOCK_INVENTORY_ADD_SUBMISSION_SQL = `
SELECT submission_id, fingerprint, state, response_status, response_body
FROM inventory_add_submissions
WHERE submission_id = $1
FOR UPDATE
`;

export const SAVE_INVENTORY_ADD_SUBMISSION_SQL = `
UPDATE inventory_add_submissions
SET state = $2,
    response_status = $3,
    response_body = $4::jsonb,
    completed_at = CASE WHEN $2 = 'completed' THEN NOW() ELSE completed_at END
WHERE submission_id = $1
`;

export const FIND_INVENTORY_ADD_CANDIDATES_SQL = `
SELECT id, sku, code, name, notes, quantity, retail, cost, fees, postage, postage_group,
       on_ebay, ebay_status, ebay_notes, needs_pics,
       battery_health, server_cpu_1, server_cpu_2, server_ram, server_hdd
FROM products
WHERE LEFT(UPPER(BTRIM(COALESCE(sku, ''))), 1) = $1
  AND (
    regexp_replace(upper(coalesce(code, '')), '[^A-Z0-9]', '', 'g') = $2
    OR regexp_replace(upper(coalesce(name, '')), '[^A-Z0-9]', '', 'g') = $2
    OR regexp_replace(upper(coalesce(code, '')), '[^A-Z0-9]', '', 'g') = ANY($3::text[])
    OR (
      (code IS NULL OR BTRIM(code) = '')
      AND regexp_replace(upper(coalesce(name, '')), '[^A-Z0-9]', '', 'g') = ANY($3::text[])
    )
    OR EXISTS (
      SELECT 1
      FROM unnest($3::text[]) AS token
      WHERE length(token) >= 6
        AND (
          regexp_replace(upper(coalesce(code, '')), '[^A-Z0-9]', '', 'g') LIKE '%' || token || '%'
          OR regexp_replace(upper(coalesce(name, '')), '[^A-Z0-9]', '', 'g') LIKE '%' || token || '%'
        )
    )
    OR (
      length($2) >= 6
      AND (
        regexp_replace(upper(coalesce(code, '')), '[^A-Z0-9]', '', 'g') LIKE '%' || $2 || '%'
        OR regexp_replace(upper(coalesce(name, '')), '[^A-Z0-9]', '', 'g') LIKE '%' || $2 || '%'
      )
    )
  )
ORDER BY sku ASC
`;
