// Manual additive migration. Never imported by application startup.
// Creates customer_id_images only. Does not read or write image bytes.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CREATE_CUSTOMER_ID_IMAGES_SQL,
  openConfirmedClient,
  publicError,
  verifiedTableColumns,
} from '../src/customerIdImages.js';

const CONFIRMATION_ENV = 'ALLOW_CUSTOMER_ID_IMAGE_TABLE';
const CONFIRMATIONS = {
  development: 'YES_CREATE_CUSTOMER_ID_IMAGE_TABLE_IN_DEVELOPMENT',
  production: 'YES_CREATE_CUSTOMER_ID_IMAGE_TABLE_IN_PRODUCTION',
};

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function main() {
  await import('dotenv/config');
  let client = null;
  let began = false;
  try {
    client = await openConfirmedClient(process.env, CONFIRMATION_ENV, CONFIRMATIONS);
    await client.query('BEGIN');
    began = true;
    const before = await verifiedTableColumns(client);
    const already = before.missing.length === 0 && before.imageTypeOk;
    if (!already) await client.query(CREATE_CUSTOMER_ID_IMAGES_SQL);
    const after = await verifiedTableColumns(client);
    if (after.missing.length || !after.imageTypeOk) {
      fail('Customer ID image table could not be verified.');
      throw new Error('VERIFY_FAILED');
    }
    await client.query('COMMIT');
    began = false;
    console.log(
      already
        ? 'Customer ID image table already present and verified. No image bytes were read.'
        : 'Customer ID image table created and verified. No image bytes were read.'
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
      fail(publicError(err, 'Customer ID image table migration failed.'));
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

if (isExecutedDirectly()) await main();
