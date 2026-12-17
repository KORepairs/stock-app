// Manual copy from the running container's upload directory into PostgreSQL.
// Never imported by application startup. Never deletes a file or a stored image.
// Prints counts only.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COPY_REPORT_KEYS,
  assertSourceDirectory,
  copyReferencedImages,
  copyReportNeedsReview,
  openConfirmedClient,
  publicError,
} from '../src/customerIdImages.js';

const CONFIRMATION_ENV = 'ALLOW_CUSTOMER_ID_IMAGE_COPY';
const CONFIRMATIONS = {
  development: 'YES_COPY_CUSTOMER_ID_IMAGES_IN_DEVELOPMENT',
  production: 'YES_COPY_CUSTOMER_ID_IMAGES_IN_PRODUCTION',
};

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function printReport(report) {
  for (const key of COPY_REPORT_KEYS) console.log(`${key}: ${report[key]}`);
}

async function main() {
  await import('dotenv/config');
  let client = null;
  try {
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const sourceDir = assertSourceDirectory(process.env.CUSTOMER_ID_IMAGE_SOURCE_DIR, projectRoot);
    client = await openConfirmedClient(process.env, CONFIRMATION_ENV, CONFIRMATIONS);
    const report = await copyReferencedImages(client, sourceDir);
    printReport(report);
    if (copyReportNeedsReview(report)) {
      fail('Image copy needs review. No file was deleted.');
    } else {
      console.log('Image copy verified. No file was deleted.');
    }
  } catch (err) {
    if (process.exitCode !== 1) {
      fail(publicError(err, 'Image copy failed. No file was deleted.'));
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
