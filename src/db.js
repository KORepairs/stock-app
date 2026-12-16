// src/db.js
import { pool, pgQuery, withTransaction } from './pg.js';
import { EXPECTED_COLUMNS, EXPECTED_TABLES } from './schema.js';
import { STOCKTAKE_MIGRATION_STATEMENTS } from './stocktakeSchema.js';
import {
  CREATE_PRODUCTS_CODE_NON_S_UQ_SQL,
  CREATE_PRODUCTS_S_CODE_NOTES_UQ_SQL,
  LOCK_PRODUCTS_SQL,
  MIXED_CODE_INDEX_INIT_ERROR,
  VERIFY_CODE_INDEX_INIT_ERROR,
} from './categorySIdentity.js';
import {
  INDEX_STATE,
  inspectProductsCodeIndexes,
  oidEqual,
  planInitDbProductsCodeIndexes,
  resolvePublicProductsTable,
} from './productsCodeIndexState.js';

/**
 * Read-only schema check for normal application startup.
 * Queries information_schema only. Never CREATE/ALTER/UPDATE/DELETE/INSERT/DROP/TRUNCATE.
 */
export async function assertSchema() {
  if (!pool) {
    throw new Error('Database is not configured. Schema cannot be verified.');
  }

  const { rows: tableRows } = await pgQuery(
    `
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
      AND table_name = ANY($1)
    `,
    [EXPECTED_TABLES]
  );

  const presentTables = new Set(tableRows.map((row) => String(row.table_name)));
  const missingTables = EXPECTED_TABLES.filter((name) => !presentTables.has(name));
  if (missingTables.length) {
    throw new Error(`Database schema is incomplete. Missing tables: ${missingTables.join(', ')}`);
  }

  const { rows: columnRows } = await pgQuery(
    `
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = ANY($1)
    `,
    [EXPECTED_TABLES]
  );

  const presentColumns = new Map();
  for (const row of columnRows) {
    const tableName = String(row.table_name);
    if (!presentColumns.has(tableName)) presentColumns.set(tableName, new Set());
    presentColumns.get(tableName).add(String(row.column_name));
  }

  const missingColumns = [];
  for (const tableName of EXPECTED_TABLES) {
    const expected = EXPECTED_COLUMNS[tableName] || [];
    const actual = presentColumns.get(tableName) || new Set();
    for (const columnName of expected) {
      if (!actual.has(columnName)) {
        missingColumns.push(`${tableName}.${columnName}`);
      }
    }
  }

  if (missingColumns.length) {
    throw new Error(
      `Database schema is incomplete. Missing columns: ${missingColumns.join(', ')}`
    );
  }
}

/**
 * LEGACY mutating migrations. Retained for review of historical production schema.
 * Must not be called on application startup. Use assertSchema() instead.
 */
export async function initDb() {
  // Products table
  await pgQuery(`
    CREATE TABLE IF NOT EXISTS products (
      id        SERIAL PRIMARY KEY,
      sku       TEXT UNIQUE NOT NULL,
      code      TEXT,
      name      TEXT NOT NULL,
      notes     TEXT,
      on_ebay   INTEGER DEFAULT 0,
      cost      NUMERIC DEFAULT 0,
      retail    NUMERIC DEFAULT 0,
      fees      NUMERIC DEFAULT 0,
      postage   NUMERIC DEFAULT 0,
      quantity  INTEGER DEFAULT 0
    );
  `);

  // eBay listing workflow fields (safe migrations)
await pgQuery(`
  ALTER TABLE products
    ADD COLUMN IF NOT EXISTS ebay_status TEXT NOT NULL DEFAULT 'not_listed',
    ADD COLUMN IF NOT EXISTS ebay_notes  TEXT;
`);


  await pgQuery(`ALTER TABLE products ADD COLUMN IF NOT EXISTS code TEXT;`);

  if (pool) {
    await withTransaction(async (client) => {
      const resolvedTable = await resolvePublicProductsTable(client);
      if (!resolvedTable || String(resolvedTable.relkind) !== 'r' || resolvedTable.oid == null) {
        throw new Error(MIXED_CODE_INDEX_INIT_ERROR);
      }
      const pinnedOid = resolvedTable.oid;

      await client.query(LOCK_PRODUCTS_SQL);

      const lockedTable = await resolvePublicProductsTable(client);
      if (
        !lockedTable ||
        String(lockedTable.relkind) !== 'r' ||
        !oidEqual(lockedTable.oid, pinnedOid)
      ) {
        throw new Error(MIXED_CODE_INDEX_INIT_ERROR);
      }

      const first = await inspectProductsCodeIndexes(client, pinnedOid);
      if (!first.ok) {
        throw new Error(MIXED_CODE_INDEX_INIT_ERROR);
      }

      const plan = planInitDbProductsCodeIndexes(first.state);
      if (plan.action === 'noop') {
        return;
      }
      if (plan.action !== 'create') {
        throw new Error(plan.error || MIXED_CODE_INDEX_INIT_ERROR);
      }

      await client.query(CREATE_PRODUCTS_CODE_NON_S_UQ_SQL);
      await client.query(CREATE_PRODUCTS_S_CODE_NOTES_UQ_SQL);

      const verified = await inspectProductsCodeIndexes(client, pinnedOid);
      if (!verified.ok || verified.state !== INDEX_STATE.NEW) {
        throw new Error(VERIFY_CODE_INDEX_INIT_ERROR);
      }
    });
  }


// One-time backfill: map legacy on_ebay to new ebay_status
await pgQuery(`
  UPDATE products
  SET ebay_status = 'listed'
  WHERE on_ebay IS TRUE
    AND (ebay_status IS NULL OR ebay_status = 'not_listed');
`);



  // Sales table
  await pgQuery(`
    CREATE TABLE IF NOT EXISTS sales (
      id          SERIAL PRIMARY KEY,
      product_id  INTEGER REFERENCES products(id),
      sku         TEXT NOT NULL,
      quantity    INTEGER NOT NULL,
      unit_cost   NUMERIC,
      unit_retail NUMERIC,
      fees        NUMERIC DEFAULT 0,
      postage     NUMERIC DEFAULT 0,
      channel     TEXT,
      order_ref   TEXT,
      note        TEXT
    );
  `);

  // Refurb items table
  await pgQuery(`
    CREATE TABLE IF NOT EXISTS refurb_items (
      id           SERIAL PRIMARY KEY,
      sku          TEXT,                    -- optional: link to a stock SKU if you want
      serial       TEXT,                    -- device serial / IMEI
      description  TEXT NOT NULL,           -- e.g. "iPhone 11 128GB Black"
      status       TEXT NOT NULL DEFAULT 'refurb',         -- strip / refurb / scrap / complete
      parts_status TEXT NOT NULL DEFAULT 'none',           -- none / needs_parts / awaiting_parts / has_parts
      supplier     TEXT,                    -- where it came from
      cost         NUMERIC DEFAULT 0,       -- what you paid
      retail       NUMERIC DEFAULT 0,       -- target resale price
      notes        TEXT,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pgQuery(`ALTER TABLE refurb_items ADD COLUMN IF NOT EXISTS cpu TEXT;`);
  // --- Extra fields for different refurb categories (phones/tablets/consoles) ---
  await pgQuery(`ALTER TABLE refurb_items ADD COLUMN IF NOT EXISTS category TEXT;`);
  await pgQuery(`ALTER TABLE refurb_items ADD COLUMN IF NOT EXISTS colour TEXT;`);
  await pgQuery(`ALTER TABLE refurb_items ADD COLUMN IF NOT EXISTS storage TEXT;`);
  await pgQuery(`ALTER TABLE refurb_items ADD COLUMN IF NOT EXISTS controller TEXT;`);

  // Default existing refurb items to 'laptop' so they appear in laptop/pc view
await pgQuery(`
  UPDATE refurb_items
  SET category = 'laptop'
  WHERE category IS NULL;
`);




    // Refurb details (extra info + checklist per refurb item)
  await pgQuery(`
    CREATE TABLE IF NOT EXISTS refurb_details (
      refurb_id     INTEGER PRIMARY KEY REFERENCES refurb_items(id) ON DELETE CASCADE,

      specs_cpu     TEXT,
      specs_ram     TEXT,
      specs_storage TEXT,
      specs_gpu     TEXT,
      specs_screen  TEXT,
      os_version    TEXT,

      parts_needed  TEXT,
      parts_cost    NUMERIC(10,2) DEFAULT 0,

      checklist     JSONB NOT NULL DEFAULT '{}'::jsonb,
      notes         TEXT,

      updated_at    TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // --- Extra specs for non-laptop devices (safe migrations) ---
await pgQuery(`
  ALTER TABLE refurb_details
    ADD COLUMN IF NOT EXISTS specs_colour    TEXT,
    ADD COLUMN IF NOT EXISTS specs_network   TEXT,
    ADD COLUMN IF NOT EXISTS specs_condition TEXT,
    ADD COLUMN IF NOT EXISTS specs_firmware  TEXT,
    ADD COLUMN IF NOT EXISTS specs_region    TEXT,
    ADD COLUMN IF NOT EXISTS specs_bundle    TEXT;
`);


    await pgQuery(`CREATE INDEX IF NOT EXISTS refurb_details_updated_idx ON refurb_details(updated_at);`);


  // eBay quantity update queue (what you need to go change on eBay later)
  await pgQuery(`
    CREATE TABLE IF NOT EXISTS ebay_updates (
      id         SERIAL PRIMARY KEY,
      sku        TEXT NOT NULL,
      code       TEXT,
      delta      INTEGER NOT NULL,         -- how much stock changed (+/-)
      old_qty    INTEGER NOT NULL,
      new_qty    INTEGER NOT NULL,
      note       TEXT,
      done       BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Customers table (for repeat trade-ins)
await pgQuery(`
  CREATE TABLE IF NOT EXISTS customers (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT,
    email TEXT,
    id_image_path TEXT,
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );
`);

// Add missing columns safely (schema migrations)
await pgQuery(`
  ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS address TEXT;
`);

await pgQuery(`
  ALTER TABLE trade_ins
  ADD COLUMN IF NOT EXISTS customer_address TEXT;
`);


// Export log table (tracks last CSV export time)
await pgQuery(`
  CREATE TABLE IF NOT EXISTS export_logs (
    key TEXT PRIMARY KEY,
    last_exported TIMESTAMPTZ NOT NULL
  );
`);



  // Make sure created_at exists on both tables
  await pgQuery(`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
  `);

  await pgQuery(`
    ALTER TABLE sales
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
  `);

  // Make sure created_at exists on refurb_items too (safe even if already there)
  await pgQuery(`
    ALTER TABLE refurb_items
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
  `);

  // Trade-in records
await pgQuery(`
  CREATE TABLE IF NOT EXISTS trade_ins (
    id SERIAL PRIMARY KEY,
    customer_name   TEXT NOT NULL,
    customer_phone  TEXT,
    customer_email  TEXT,
    serial          TEXT,
    device_desc     TEXT NOT NULL,
    valuation       NUMERIC(10,2),
    agreed_value    NUMERIC(10,2),
    id_image_path   TEXT,
    refurb_id       INTEGER,
    created_at      TIMESTAMPTZ DEFAULT NOW()
  );
`);

await pgQuery(`CREATE INDEX IF NOT EXISTS customers_name_idx  ON customers (name);`);
await pgQuery(`CREATE INDEX IF NOT EXISTS customers_phone_idx ON customers (phone);`);
await pgQuery(`CREATE INDEX IF NOT EXISTS customers_email_idx ON customers (email);`);

await pgQuery(`
  ALTER TABLE trade_ins
  ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES customers(id);
`);

await pgQuery(`
  CREATE TABLE IF NOT EXISTS backup_files (
    id SERIAL PRIMARY KEY,
    filename TEXT NOT NULL,
    file_data BYTEA NOT NULL,
    created_at TIMESTAMP DEFAULT NOW()
  );
`);

for (const statement of STOCKTAKE_MIGRATION_STATEMENTS) {
  await pgQuery(statement);
}

await pgQuery(`
  ALTER TABLE products
  ALTER COLUMN battery_health TYPE TEXT
  USING battery_health::TEXT;
`);

await pgQuery(`
  ALTER TABLE products
  ADD COLUMN IF NOT EXISTS server_cpu_1 TEXT,
  ADD COLUMN IF NOT EXISTS server_cpu_2 TEXT,
  ADD COLUMN IF NOT EXISTS server_ram TEXT,
  ADD COLUMN IF NOT EXISTS server_hdd TEXT;
`);


}

