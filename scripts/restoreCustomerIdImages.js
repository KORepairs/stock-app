// Independent restore of the encrypted customer ID image backup.
// Inserts into customer_id_images only. Does not truncate or restore any other table.
// Prints counts only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  openConfirmedClient,
  openImageBackup,
  publicError,
  restoreImageRecords,
} from '../src/customerIdImages.js';

const CONFIRMATION_ENV = 'ALLOW_CUSTOMER_ID_IMAGE_RESTORE';
const CONFIRMATIONS = {
  development: 'YES_RESTORE_CUSTOMER_ID_IMAGES_IN_DEVELOPMENT',
  production: 'YES_RESTORE_CUSTOMER_ID_IMAGES_IN_PRODUCTION',
};

const REPORT_KEYS = [
  'images_in_archive',
  'inserted',
  'already_present',
  'checksum_conflicts',
  'rejected_records',
  'verification_failures',
];

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function main() {
  await import('dotenv/config');
  let client = null;
  try {
    const backupPath = process.env.CUSTOMER_ID_IMAGE_BACKUP_PATH;
    if (typeof backupPath !== 'string' || !path.isAbsolute(backupPath)) {
      throw new Error('The backup path must be absolute.');
    }
    const sealed = await fs.promises.readFile(backupPath);
    const records = openImageBackup(sealed, process.env.CUSTOMER_ID_IMAGE_BACKUP_KEY);
    client = await openConfirmedClient(process.env, CONFIRMATION_ENV, CONFIRMATIONS);
    const report = await restoreImageRecords(client, records);
    for (const key of REPORT_KEYS) console.log(`${key}: ${report[key]}`);
    if (report.checksum_conflicts || report.rejected_records || report.verification_failures) {
      fail('Image restore needs review. No other table was changed.');
    } else {
      console.log('Image restore verified. No other table was changed.');
    }
  } catch (err) {
    if (process.exitCode !== 1) {
      fail(publicError(err, 'Image restore failed.'));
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
