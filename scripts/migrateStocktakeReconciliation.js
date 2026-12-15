// Manual one-shot migration. Never imported by application startup.
// Creates stocktake preview and audit tables. Does not modify product rows.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { resolvePgConfig } from '../src/pgConfig.js';
import {
  STOCKTAKE_MIGRATION_STATEMENTS,
  STOCKTAKE_PREVIEW_COLUMNS,
  STOCKTAKE_PREVIEWS_TABLE,
  STOCKTAKE_RECONCILIATION_COLUMNS,
  STOCKTAKE_RECONCILIATIONS_TABLE,
} from '../src/stocktakeSchema.js';

const { Client } = pg;

const CONFIRMATIONS = {
  development: 'YES_CREATE_STOCKTAKE_RECONCILIATION_TABLES_IN_DEVELOPMENT',
  production: 'YES_CREATE_STOCKTAKE_RECONCILIATION_TABLES_IN_PRODUCTION',
};

const EXPECTED = {
  [STOCKTAKE_RECONCILIATIONS_TABLE]: STOCKTAKE_RECONCILIATION_COLUMNS,
  [STOCKTAKE_PREVIEWS_TABLE]: STOCKTAKE_PREVIEW_COLUMNS,
};

function fail(message, err) {
  console.error(message);
  if (err && typeof err === 'object') {
    const name = err.name ? String(err.name) : '';
    const code = err.code ? String(err.code) : '';
    if (name || code) console.error(`Diagnostic: ${[name, code].filter(Boolean).join(' ')}`);
  }
  process.exitCode = 1;
}

async function columnMap(client) {
  const { rows } = await client.query(
    `
    SELECT table_name, column_name
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1)
    `,
    [Object.keys(EXPECTED)]
  );
  const present = new Map();
  for (const row of rows) {
    const tableName = String(row.table_name);
    if (!present.has(tableName)) present.set(tableName, new Set());
    present.get(tableName).add(String(row.column_name));
  }
  return present;
}

function missingColumns(present) {
  const missing = [];
  for (const [tableName, columns] of Object.entries(EXPECTED)) {
    const actual = present.get(tableName) || new Set();
    if (actual.size === 0) missing.push(tableName);
    for (const column of columns) {
      if (!actual.has(column)) missing.push(`${tableName}.${column}`);
    }
  }
  return missing;
}

async function main() {
  await import('dotenv/config');

  const nodeEnv = String(process.env.NODE_ENV || '').trim();
  if (nodeEnv !== 'development' && nodeEnv !== 'production') {
    fail('Refusing to migrate: NODE_ENV must be exactly "development" or "production".');
    return;
  }
  if (process.env.ALLOW_STOCKTAKE_RECONCILIATION_MIGRATION !== CONFIRMATIONS[nodeEnv]) {
    fail(
      `Refusing to migrate: ALLOW_STOCKTAKE_RECONCILIATION_MIGRATION must be exactly the ${nodeEnv} confirmation value.`
    );
    return;
  }

  console.log(`Target environment: ${nodeEnv}`);
  console.log('This script is manual and must never run at application startup.');

  const resolved = resolvePgConfig(process.env);
  if (!resolved.ok) {
    fail('Refusing to migrate: a valid DATABASE_URL or the complete PGHOST, PGPORT, PGDATABASE, PGUSER and PGPASSWORD set is required.');
    return;
  }

  let client = null;
  let began = false;
  try {
    client = new Client(resolved.config);
    await client.connect();
    await client.query('BEGIN');
    began = true;

    const before = missingColumns(await columnMap(client));
    const already = before.length === 0;
    if (!already) {
      for (const statement of STOCKTAKE_MIGRATION_STATEMENTS) {
        await client.query(statement);
      }
    }

    const after = missingColumns(await columnMap(client));
    if (after.length) {
      fail(`Stocktake tables could not be verified. Missing: ${after.join(', ')}`);
      throw new Error('VERIFY_FAILED');
    }

    await client.query('COMMIT');
    began = false;
    console.log(
      already
        ? 'Stocktake reconciliation tables already present and verified. No product data was changed.'
        : 'Stocktake reconciliation tables created and verified. No product data was changed.'
    );
  } catch (err) {
    if (began && client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Keep the original error.
      }
    }
    if (process.exitCode !== 1) {
      fail('Stocktake reconciliation migration failed. No connection details are logged.', err);
    }
  } finally {
    if (client) {
      try {
        await client.end();
      } catch {
        // Ignore disconnect errors.
      }
    }
  }
}

function isExecutedDirectly() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return fileURLToPath(import.meta.url) === path.resolve(argv1);
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  await main();
}
