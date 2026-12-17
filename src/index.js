// src/index.js
import 'dotenv/config';

// test deploy

import exportsRouter from "./routes/exports.js";
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import auth from 'basic-auth';
import { fileURLToPath } from 'url';
import { pgQuery, withTransaction } from './pg.js';
import { registerStocktakeRoutes } from './stocktakeRoutes.js';
import { assertSchema } from './db.js'
import {
  listProductsPG,
  createProductPG,
  getProductByIdPG,
  getProductByCodePG,
  findProductsBySkuOrCodePG,
  adjustQtyPG,
  setQtyPG,
  insertSalePG,
  listSalesPG,
  getNextSkuForCategoryPG,
  listEbayUpdatesPG,
  setEbayUpdateDonePG,
  getNextRefurbSkuPG,
  applyProductEbayStatusPG,
  ebayStatusCountsPG,
  dashboardCountsPG,
  listLossMakingPG,
  getProductBySkuPG,
  findProductsByCodePG,
  listDuplicateReviewProductsPG,
  buildDuplicateReview,
} from './pgProducts.js';
import {
  attachDecisionsToReview,
  establishBasicAuthIdentity,
  formatDecisionSaveResponse,
  prepareDecisionSave,
  reviewedByFromRequest,
  validateDecisionBody,
} from './duplicateReview.js';
import {
  listDuplicateReviewDecisionsPG,
  upsertDuplicateReviewDecisionPG,
} from './pgDuplicateReviewDecisions.js';
import {
  INVALID_PRODUCT_SKU_ERROR,
  RETIRED_CATEGORY_C_ERROR,
  canonicalSku,
  isInvalidProductSkuError,
  isRetiredCategoryCError,
  planRetiredCRefurbCompletion,
  retiredCAddSmartError,
  retiredCCreateError,
  retiredCUpdateError,
  skuHasRetiredCPrefix,
} from './retiredCategoryC.js';
import {
  combinePostageFromUpdate,
  getPostagePrice,
  resolvePostageAssignment,
} from './postageAutoAssignment.js';
import {
  canonicalNotesIdentity,
  planCategorySAddSmart,
  uniqueViolationError,
} from './categorySIdentity.js';
import {
  partsNeededListWhereSql,
  refurbActiveStatusSql,
} from './dashboardPredicates.js';
import {
  productIsAlreadyListed,
  recordListedQuantityIncreasePG,
} from './ebayQuantityUpdates.js';
import {
  assertZipUpload,
  createBackupUpload,
  createImageUpload,
  discardRequestUpload,
  clientSentIdImagePath,
  receiveSingle,
  registerProtectedUploads,
  uploadLocations,
} from './uploadSecurity.js';
import {
  findCustomerIdImage,
  imageRecordFromUpload,
  insertCustomerIdImage,
  linkCustomerIdImage,
} from './customerIdImages.js';
import archiver from 'archiver';
import cron from 'node-cron';
import AdmZip from 'adm-zip';
import { parse } from 'csv-parse/sync';

function categoryFromSkuPrefix(sku) {
  const s = String(sku || '').trim().toUpperCase();
  const p = s.charAt(0);

  if (p === 'L') return 'laptop';
  if (p === 'M') return 'pc';
  if (p === 'V') return 'phone';
  if (p === 'T' || p === 'Q') return 'tablet';
  if (p === 'H') return 'console';
  if (p === 'K') return 'monitor';

  return null;
}



/* ---------- Paths ---------- */
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

/* ---------- App ---------- */
const app = express();


// New ID images are stored in PostgreSQL. Existing /uploads/<name>
// references are served from that table. Backup zips use a private temp
// directory that is not served. A file still on disk is served only when
// the database has no row for that name.
const { uploadDir, tempDir } = uploadLocations(path.join(__dirname, '..'));
const imageUpload = createImageUpload();
const backupUpload = createBackupUpload(tempDir);
registerProtectedUploads(app, {
  uploadDir,
  parseAuth: auth,
  loadStoredImage: (storedName) => findCustomerIdImage(pgQuery, storedName),
});


console.log('[startup] BASIC_USER:',
  process.env.BASIC_USER ? '(set)' : '(missing)',
  'BASIC_PASS:',
  process.env.BASIC_PASS ? '(set)' : '(missing)'
);

const USER = process.env.BASIC_USER || '';
const PASS = process.env.BASIC_PASS || '';
const PUBLIC_PATHS = new Set(['/api/health', '/api/health/db']);

app.use((req, res, next) => {
  if (PUBLIC_PATHS.has(req.path)) {
    return next();
  }
  if (USER.trim() === '' || PASS.trim() === '') {
    return res
      .status(503)
      .type('text/plain')
      .send('The application is unavailable because authentication is not configured.');
  }

  const identity = establishBasicAuthIdentity(USER, PASS, auth(req));
  if (identity.allow) {
    req.authenticatedBasicUser = identity.authenticatedBasicUser;
    return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="stock-app"');
  return res.status(401).send('Authentication required');
});

app.use(cors());
app.use(express.json());
app.use("/api/exports", exportsRouter);


/* ---------- Static / Pages ---------- */
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// Must be registered before express.static so the obsolete iframe shell is
// not served from public/index.html.
app.get('/index.html', (req, res) => res.redirect('/'));

app.use(express.static(PUBLIC_DIR, { index: false }));

app.get('/', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'dashboard.html')));
app.get('/products',       (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'products.html')));
app.get('/products/list',  (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'products-list.html')));
app.get('/duplicate-review', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'duplicate-review.html')));
app.get('/import',         (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'import.html')));
app.get('/scan',           (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'scan.html')));
app.get('/stocktake',      (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'stocktake.html')));
registerStocktakeRoutes(app, { publicDir: PUBLIC_DIR, query: pgQuery, withTransaction });
app.get('/report/sales',   (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'report-sales.html')));
app.get('/report/stock',   (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'report-stock.html')));
app.get('/quick-add',      (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'quick-add.html')));
app.get('/refurb',         (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'refurb.html')));
app.get('/refurb/complete', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'refurb-complete.html')));
app.get('/refurb/josh', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'refurb-josh.html')));
app.get('/refurb/sold', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'refurb-sold.html')));
app.get('/refurb/add',  (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'refurb-add.html')));
app.get('/refurb/list', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'refurb.html')));
app.get('/refurb/retired', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'refurb-retired.html')));
app.get('/refurb/:id', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'refurb-detail.html')));
app.get('/tradein',        (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'tradein.html')));
app.get('/tradeins',       (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'tradeins.html')));
app.get('/report-sales',   (req, res) => {res.sendFile(path.join(__dirname, '..', 'public', 'report-sales.html'));});
app.get('/inventory-add', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'inventory-add.html')));
app.get('/report/ebay-updates', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'report-ebay-updates.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'dashboard.html')));
app.get('/restore', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'restore.html')));
app.get('/backup', (req, res) => {
res.sendFile(path.join(PUBLIC_DIR, 'backup.html'));
});







/* Health once */
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Health check for Postgres
app.get('/api/test-items', async (req, res) => {
  try {
    const result = await pgQuery(
      'SELECT id, name FROM test_items ORDER BY id ASC'
    );

    res.json({
      ok: true,
      rows: result.rows,
    });
  } catch (err) {
    console.error('Error fetching test_items:', err);
    res.status(500).json({
      ok: false,
      error: err.message,
    });
  }
});



app.get('/api/health/db', async (req, res) => {
  try {
    const { rows } = await pgQuery('select now() as now');
    res.json({ ok: true, db: true, now: rows[0].now });
  } catch (err) {
    console.error('[PG health]', err);
    res.status(500).json({ ok: true, db: false, error: err.message });
  }
});

async function setEbayStatus(productId, status, queryFn = pgQuery) {
  return applyProductEbayStatusPG(
    productId,
    { ebay_status: status },
    queryFn
  );
}

async function findProductByLooseCodePG(codeNorm) {
  const { rows } = await pgQuery(
    `
    SELECT *
    FROM products
    WHERE
      UPPER(name)  LIKE '%' || $1 || '%'
      OR UPPER(COALESCE(notes,'')) LIKE '%' || $1 || '%'
    ORDER BY sku ASC
    LIMIT 5;
    `,
    [codeNorm]
  );
  return rows;
}

app.get('/api/dashboard/loss-making', async (req, res) => {
  try {
    const rows = await listLossMakingPG();
    const totalLoss = rows.reduce((sum, row) => {
      const n = Number(row.total_profit);
      return Number.isFinite(n) ? sum + n : sum;
    }, 0);

    res.json({
      count: rows.length,
      totalLoss,
      rows,
    });
  } catch (err) {
    console.error('dashboard loss-making error:', err);
    res.status(500).json({ error: 'Failed to load loss-making stock' });
  }
});

app.get('/api/dashboard/counts', async (req, res) => {
  try {
    const counts = await dashboardCountsPG();
    res.json(counts);
  } catch (err) {
    console.error('dashboard counts error:', err);
    res.status(500).json({ error: 'Failed to load dashboard counts' });
  }
});
/* ---------- API: Products ---------- */

app.get('/api/products', async (req, res) => {
  try {
    const ebay_status = req.query.ebay_status ? String(req.query.ebay_status) : undefined;
    const needs_pics = req.query.needs_pics ? String(req.query.needs_pics) : undefined;
    const loss = req.query.loss ? String(req.query.loss) : undefined;
    const rows = await listProductsPG({ ebay_status, needs_pics, loss });

    res.json(rows);
  } catch (err) {
    console.error('PG listProducts error:', err);
    res.status(500).json({ error: 'Failed to load products' });
  }
});

app.get('/api/products/duplicate-review', async (req, res) => {
  try {
    const rows = await listDuplicateReviewProductsPG();
    const decisionRows = await listDuplicateReviewDecisionsPG();
    const review = attachDecisionsToReview(buildDuplicateReview(rows), decisionRows);
    res.json({
      generatedAt: new Date().toISOString(),
      ...review,
    });
  } catch (err) {
    console.error('PG duplicate-review error:', err);
    return res.status(500).json({ error: 'Failed to load duplicate review' });
  }
});

app.put('/api/products/duplicate-review/decision', async (req, res) => {
  try {
    const validated = validateDecisionBody(req.body);
    if (!validated.ok) {
      return res.status(400).json({ error: validated.error });
    }

    const rows = await listDuplicateReviewProductsPG();
    const review = buildDuplicateReview(rows);
    const prepared = prepareDecisionSave(review.groups, validated.value);
    if (!prepared.ok) {
      return res.status(409).json({ error: prepared.error });
    }

    const saved = await upsertDuplicateReviewDecisionPG({
      ...prepared.record,
      reviewedBy: reviewedByFromRequest(req),
    });

    return res.json(formatDecisionSaveResponse(saved));
  } catch (err) {
    console.error('PG duplicate-review decision error:', err);
    return res.status(500).json({ error: 'Failed to save duplicate review decision' });
  }
});

app.get('/api/products/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'invalid id' });

  try {
    const row = await getProductByIdPG(id);
    if (!row) return res.status(404).json({ error: 'not found' });
    res.json(row);
  } catch (err) {
    console.error('PG getProduct error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Move a Josh item back to refurb queue
app.put('/api/refurb/:id/back-to-queue', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });

    const { rows } = await pgQuery(
      `UPDATE refurb_items
       SET status = 'refurb'
       WHERE id = $1
       RETURNING *;`,
      [id]
    );

    if (!rows[0]) return res.status(404).json({ error: 'not found' });

    res.json({ ok: true, item: rows[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to move back to queue' });
  }
});

// Move a retired refurb item back into the refurb queue
app.put('/api/refurb/:id/unretire', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid id' });

    // set it back to refurb queue
    const { rows } = await pgQuery(
      `UPDATE refurb_items
       SET status = 'refurb'
       WHERE id = $1
       RETURNING *;`,
      [id]
    );

    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    return res.json(rows[0]);
  } catch (err) {
    console.error('unretire failed:', err);
    res.status(500).json({ error: 'Failed to move item back to refurb' });
  }
});


// Update (normalized, clears notes when blank) - Postgres
app.put('/api/products/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    const existing = await getProductByIdPG(id);
    if (!existing) return res.status(404).json({ error: 'not found' });

    const body = req.body || {};
    const codeProvided = Object.prototype.hasOwnProperty.call(body, 'code');
    const {
  sku,
  name,
  quantity = 0,
  onEbay = false,
  retail = 0,
  cost = 0,
  fees = 0,
  notes = null,
  battery_health = null,
  server_cpu_1 = null,
server_cpu_2 = null,
server_ram = null,
server_hdd = null,
} = body;

    if (typeof sku !== 'string') {
      return res.status(400).json({ error: 'sku is required' });
    }
    const skuNorm = canonicalSku(sku);
    if (!skuNorm) {
      return res.status(400).json({ error: 'sku is required' });
    }
    const existingSkuNorm = canonicalSku(existing.sku);
    const retiredCError = retiredCUpdateError(skuNorm, existingSkuNorm);
    if (retiredCError) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }
    const codeNorm = !codeProvided
  ? null
  : (body.code == null || String(body.code).trim() === '')
  ? null
  : String(body.code).trim().toUpperCase();

    const notesNorm = (notes == null || String(notes).trim() === '')
      ? null
      : String(notes).trim();

    const retailNum = Number(retail) || 0;
    const combinedPostage = combinePostageFromUpdate({
      existing,
      body,
    });
    const resolvedPostage = resolvePostageAssignment({
      sku: skuNorm,
      retail: retailNum,
      ebay_status: existing.ebay_status,
      postage_group: combinedPostage.postage_group,
      postage: combinedPostage.postage,
    });

const data = {
  id,
  sku: skuNorm,
  name: String(name || '').trim(),
  notes: notesNorm,
  on_ebay:
    onEbay === true || onEbay === 'yes' || onEbay === 1
      ? 1
      : 0,
  retail: retailNum,
  cost: Number(retail || 0) * 0.20,
  fees: Number(retail || 0) * 0.25,
  postage_group: resolvedPostage.postage_group,
postage: resolvedPostage.postage,
  quantity: Number(quantity) || 0,
  battery_health:
  battery_health == null || String(battery_health).trim() === ''
    ? null
    : String(battery_health).trim(),
  server_cpu_1: server_cpu_1 || null,
server_cpu_2: server_cpu_2 || null,
server_ram: server_ram || null,
server_hdd: server_hdd || null,
};

    const row = await withTransaction(async (client) => {
      const exec = (text, params) => client.query(text, params);
      const { rows: lockedRows } = await exec(
        'SELECT * FROM products WHERE id = $1 FOR UPDATE',
        [data.id]
      );
      const locked = lockedRows[0];
      if (!locked) return null;

      const oldQty = Number(locked.quantity) || 0;
      const { rows } = await exec(
        `
      UPDATE products
SET
  sku = $1,
  code = CASE WHEN $18::boolean THEN $2 ELSE code END,
  name = $3,
  notes = $4,
  on_ebay = $5,
  cost = $6,
  retail = $7,
  fees = $8,
  postage = $9,
  postage_group = $10,
  quantity = $11,
battery_health = $12,
server_cpu_1 = $13,
server_cpu_2 = $14,
server_ram = $15,
server_hdd = $16
WHERE id = $17
RETURNING *;

      `,
        [
          data.sku,
          codeNorm,
          data.name,
          data.notes,
          data.on_ebay,
          data.cost,
          data.retail,
          data.fees,
          data.postage,
          data.postage_group,
          data.quantity,
          data.battery_health,
          data.server_cpu_1,
          data.server_cpu_2,
          data.server_ram,
          data.server_hdd,
          data.id,
          codeProvided,
        ]
      );

      const updated = rows[0];
      if (!updated) return null;

      await recordListedQuantityIncreasePG(
        {
          sku: locked.sku,
          code: locked.code,
          oldQty,
          newQty: Number(updated.quantity) || 0,
          listed: productIsAlreadyListed(locked),
          note: null,
        },
        exec
      );

      return updated;
    });

    if (!row) return res.status(404).json({ error: 'not found' });

    res.json(row);
  } catch (err) {
    console.error('PG updateProduct error:', err);
    if (err && err.code === '23505') {
      const uniqueError = uniqueViolationError(err.constraint);
      if (uniqueError) {
        return res.status(409).json({ error: uniqueError });
      }
    }
    if (err && err.code === '23505' && err.constraint === 'products_sku_key') {
      return res.status(409).json({
        error: 'SKU is already used by another product',
      });
    }
    return res.status(500).json({ error: 'Failed to update product' });
  }
});

// Quick update eBay status / notes
app.patch('/api/products/:id/ebay', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    const { ebay_status = null, ebay_notes = null } = req.body || {};

    // Optional: validate allowed statuses
    const allowed = new Set(['not_listed', 'ready_to_list', 'listed', 'sold_on_ebay']);
    if (ebay_status && !allowed.has(String(ebay_status))) {
      return res.status(400).json({ error: 'invalid ebay_status' });
    }

    const row = await applyProductEbayStatusPG(id, {
      ebay_status: ebay_status ? String(ebay_status) : null,
      ebay_notes: ebay_notes != null ? String(ebay_notes) : null,
    });

    if (!row) return res.status(404).json({ error: 'not found' });
    res.json(row);
  } catch (err) {
    console.error('PG update ebay status error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/products/:id/needs-pics', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    // Intentionally outside postage auto-assignment: this flag-only
    // transition must not assign or clear postage.
    const { rows } = await pgQuery(
      `
      UPDATE products
      SET ebay_status = 'not_listed',
          on_ebay = 0,
          needs_pics = 'Y'
      WHERE id = $1
      RETURNING *;
      `,
      [id]
    );

    if (!rows[0]) return res.status(404).json({ error: 'not found' });

    res.json(rows[0]);
  } catch (err) {
    console.error('needs pics error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stats/ebay', async (req, res) => {
  try {
    const rows = await ebayStatusCountsPG();
    res.json(rows);
  } catch (err) {
    console.error('eBay stats error:', err);
    res.status(500).json({ error: 'Failed to load eBay stats' });
  }
});





// Lookup a product by code (SKU) using Postgres
app.get('/api/products/lookup/:code', async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();

  try {
    const matches = await findProductsBySkuOrCodePG(code);
    if (!matches.length) return res.status(404).json({ error: 'not found' });
    if (matches.length > 1) {
      return res.status(409).json({
        error: 'Identifier matches multiple products; use the exact SKU',
      });
    }
    res.json(matches[0]);
  } catch (err) {
    sendStockError(res, err, 'PG lookup error:', 'Failed to look up product');
  }
});


// Delete (Postgres)
app.delete('/api/products/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    const result = await pgQuery(
      'DELETE FROM products WHERE id = $1',
      [id]
    );

    // pgQuery returns result.rowCount
    res.json({ deleted: result.rowCount > 0 });
  } catch (err) {
    console.error('PG deleteProduct error:', err);
    res.status(500).json({ error: err.message });
  }
});


app.post('/api/products', async (req, res) => {
  try {
    const {
  sku,
  code = null, 
  name,
  quantity = 0,
  notes = null,
  onEbay = false,
  cost = 0,
  retail = 0,
  fees = 0,
  postage = 0,
  postage_group = null,
  battery_health = null,
} = req.body || {};

    if (!sku || !name) {
      return res.status(400).json({ error: 'sku and name are required' });
    }
    if (typeof sku !== 'string') {
      return res.status(400).json({ error: 'sku and name are required' });
    }

    const skuNorm = canonicalSku(sku);
    if (!skuNorm) {
      return res.status(400).json({ error: 'sku and name are required' });
    }
    const createCError = retiredCCreateError(skuNorm);
    if (createCError) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }
    const codeNorm = (code == null || String(code).trim() === '')
  ? null
  : String(code).trim().toUpperCase();

    const notesNorm = (notes == null || String(notes).trim() === '')
      ? null
      : String(notes).trim();

    const data = {
      sku: skuNorm,
      code: codeNorm,  
      name: String(name).trim(),
      notes: notesNorm,
      on_ebay: (onEbay === true || onEbay === 1 || onEbay === '1' ||
                /^yes|y|true$/i.test(String(onEbay)))
                ? 1 : 0,
      retail: Number(retail) || 0,
      cost: Number(retail) * 0.20 || 0,
      fees: Number(retail) * 0.25 || 0,
      postage: postage_group ? getPostagePrice(postage_group) : (Number(postage) || 0),
      postage_group: postage_group || null,
      quantity: Number(quantity) || 0,
    };

    const row = await createProductPG(data);
    return res.status(201).json(row);
  } catch (err) {
    if (isRetiredCategoryCError(err)) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }
    if (isInvalidProductSkuError(err)) {
      return res.status(400).json({ error: INVALID_PRODUCT_SKU_ERROR });
    }
    console.error('PG createProduct error:', err);
    return res.status(400).json({ error: err.message });
  }
});


    // Smart add product (auto SKU or bump quantity by PART NUMBER)
// Smart add product (auto SKU or bump quantity by PART NUMBER)
app.post('/api/products/add-smart', async (req, res) => {
  try {
    const {
      category,
      code,          // part number you type in
      name = '',     // optional description
      quantity = 0,
      notes = null,
      onEbay = false,
      cost = 0,
      retail = 0,
      fees = 0,
      postage = 0,
battery_health = null,
server_cpu_1 = null,
server_cpu_2 = null,
server_ram = null,
server_hdd = null,
pick_id = null,
    } = req.body || {};

    const qtyDelta = Number(quantity) || 0;

    if (!code) return res.status(400).json({ error: 'part number (code) is required' });
    if (qtyDelta <= 0) return res.status(400).json({ error: 'quantity must be > 0' });

    const addSmartCError = retiredCAddSmartError(category);
    if (addSmartCError) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }

    const codeNorm = String(code).trim().toUpperCase();

const prefix = typeof category === 'string'
  ? category.trim().toUpperCase()
  : '';
if (prefix.startsWith('C')) {
  return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
}
const isUniqueItem = prefix === 'C' || prefix === 'E';

if (prefix === 'S') {
  const notesCheck = canonicalNotesIdentity(notes);
  if (!notesCheck.ok) {
    return res.status(400).json({ error: notesCheck.error });
  }
}

// 1) Duplicate check by PART NUMBER (code)
// C batteries and E servers should NOT merge duplicates
let matches = [];

if (!isUniqueItem) {
  matches = await findProductsByCodePG(codeNorm);
}

    let incrementTarget = null;
    let createNotes = notes;

    if (prefix === 'S') {
      const plan = planCategorySAddSmart({
        prefix,
        code: codeNorm,
        notes,
        matches,
      });
      if (plan.kind === 'invalid_notes' || plan.kind === 'invalid_code') {
        return res.status(400).json({ error: plan.error });
      }
      if (plan.kind === 'ambiguous') {
        return res.status(409).json({ error: plan.error });
      }
      if (plan.kind === 'increment') {
        incrementTarget = plan.product;
      } else {
        createNotes = plan.notes;
      }
    } else if (matches.length > 1) {
      const pickId = Number(pick_id);

      if (!Number.isFinite(pickId) || pickId <= 0) {
        return res.status(409).json({
          error: `Part number found in multiple products (${matches.length}). Please choose one.`,
          candidates: matches.map(m => ({
            id: m.id,
            sku: m.sku,
            name: m.name,
            notes: m.notes,
            quantity: m.quantity,
          })),
        });
      }

      const chosen = matches.find(m => Number(m.id) === pickId);
      if (!chosen) return res.status(400).json({ error: 'pick_id not in candidates' });
      incrementTarget = chosen;
    } else if (matches.length === 1) {
      incrementTarget = matches[0];
    }

    if (incrementTarget) {
      const result = await withTransaction(async (client) => {
        const exec = (text, params) => client.query(text, params);
        const { rows: lockedRows } = await exec(
          'SELECT * FROM products WHERE id = $1 FOR UPDATE',
          [incrementTarget.id]
        );
        const existing = lockedRows[0];
        if (!existing) {
          const err = new Error('not found');
          err.statusCode = 404;
          throw err;
        }

        const oldQty = Number(existing.quantity) || 0;
        const updated = await adjustQtyPG(existing.id, qtyDelta, exec);
        if (!updated) {
          const err = new Error('not found');
          err.statusCode = 404;
          throw err;
        }
        const newQty = Number(updated.quantity) || 0;

        if (oldQty === 0 && newQty > 0) {
          await setEbayStatus(existing.id, 'ready_to_list', exec);
        }

        await recordListedQuantityIncreasePG(
          {
            sku: existing.sku,
            code: existing.code || codeNorm,
            oldQty,
            newQty,
            listed: productIsAlreadyListed(existing),
            note: notes || null,
          },
          exec
        );

        return { existing, oldQty, newQty };
      });

      return res.json({
        message: `UPDATED: SKU ${result.existing.sku} (qty ${result.oldQty} → ${result.newQty}) ✅`,
      });
    }

    // NO MATCH -> create new item (category required)
    if (!prefix) return res.status(400).json({ error: 'category is required for new items' });

    const newSku = await getNextSkuForCategoryPG(prefix);

    const created = await createProductPG({
      sku: newSku,
      code: codeNorm,
      name: name || codeNorm,
      notes: createNotes,
      on_ebay: onEbay ? 1 : 0,
      cost,
      retail,
      fees,
      postage,
      quantity: qtyDelta,

      battery_health:
  battery_health == null || String(battery_health).trim() === ''
    ? null
    : String(battery_health).trim(),

server_cpu_1: server_cpu_1 || null,
server_cpu_2: server_cpu_2 || null,
server_ram: server_ram || null,
server_hdd: server_hdd || null,
    });

    return res.json({
      message: `CREATED: New SKU ${created.sku} (qty ${created.quantity}) ✅ label the item`,
    });
  } catch (err) {
    if (isRetiredCategoryCError(err)) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }
    if (isInvalidProductSkuError(err)) {
      return res.status(400).json({ error: INVALID_PRODUCT_SKU_ERROR });
    }
    if (err && err.code === '23505') {
      const uniqueError = uniqueViolationError(err.constraint);
      if (uniqueError) {
        return res.status(409).json({ error: uniqueError });
      }
      return res.status(409).json({ error: 'A product with this identity already exists' });
    }
    console.error('add-smart failed:', err);
    res.status(500).json({ error: 'Failed to add product' });
  }
});


// List pending / done eBay updates
app.get('/api/ebay-updates', async (req, res) => {
  try {
    const done = String(req.query.done || 'false') === 'true';
    const rows = await listEbayUpdatesPG({ done });
    res.json(rows);
  } catch (err) {
    console.error('list ebay updates error:', err);
    res.status(500).json({ error: 'Failed to list eBay updates' });
  }
});

// Mark an update as done/undone
app.put('/api/ebay-updates/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    const done = !!req.body?.done;

    const row = await setEbayUpdateDonePG(id, done);
    if (!row) return res.status(404).json({ error: 'not found' });

    res.json(row);
  } catch (err) {
    console.error('set ebay update done error:', err);
    res.status(500).json({ error: 'Failed to update eBay update' });
  }
});

app.put('/api/ebay-updates/:id/relist', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    const { rows: updateRows } = await pgQuery(
      `SELECT * FROM ebay_updates WHERE id = $1`,
      [id]
    );

    const update = updateRows[0];
    if (!update) return res.status(404).json({ error: 'update not found' });

    const existingProduct = await getProductBySkuPG(update.sku);
    const product = existingProduct
      ? await setEbayStatus(existingProduct.id, 'ready_to_list')
      : null;

    await pgQuery(
      `UPDATE ebay_updates SET done = true WHERE id = $1`,
      [id]
    );

    res.json({
      ok: true,
      update,
      product: product || null,
    });
  } catch (err) {
    console.error('mark ebay update as relist error:', err);
    res.status(500).json({ error: 'Failed to mark eBay update as relist' });
  }
});



app.post("/api/barcode-queue", async (req, res) => {
  try {
    const { sku, quantity } = req.body;

    if (!sku || !quantity) {
      return res.json({ error: "Missing sku or quantity" });
    }

    for (let i = 0; i < Number(quantity); i++) {
      await pool.query(
        "INSERT INTO barcode_queue (sku) VALUES ($1)",
        [sku]
      );
    }

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.json({ error: "Failed to add to barcode queue" });
  }
});

app.get("/api/barcode-queue", async (req, res) => {
  try {
    const r = await pool.query(
      "SELECT * FROM barcode_queue ORDER BY id ASC"
    );
    res.json(r.rows);
  } catch (err) {
  console.error("BARCODE QUEUE ERROR:", err);
  res.json({ error: err.message });
}
});

app.delete("/api/barcode-queue", async (req, res) => {
  try {
    await pool.query("DELETE FROM barcode_queue");
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.json({ error: "Failed to clear queue" });
  }
});

/* ---------- API: Refurb items ---------- */

// Get all refurb items
app.get('/api/refurb', async (req, res) => {
  try {
    const view = String(req.query.view || '').trim().toLowerCase();

    // ACTIVE refurb list (queue only)
if (!view || view === 'active') {
  const { rows } = await pgQuery(
    `SELECT * FROM refurb_items
     WHERE ${refurbActiveStatusSql()}
     ORDER BY id DESC;`
  );
  return res.json(rows);
}

// COMPLETE page
if (view === 'complete') {
  const { rows } = await pgQuery(
    `SELECT * FROM refurb_items
     WHERE status = 'complete'
     ORDER BY id DESC;`
  );
  return res.json(rows);
}

if (view === 'sold') {
  const { rows } = await pgQuery(
    `SELECT r.*, COALESCE(d.parts_cost, 0) AS parts_cost
     FROM refurb_items r
     LEFT JOIN refurb_details d ON d.refurb_id = r.id
     WHERE r.status = 'sold'
     ORDER BY r.id DESC;`
  );
  return res.json(rows);
}

// JOSH page
if (view === 'josh') {
  const { rows } = await pgQuery(
    `SELECT * FROM refurb_items
     WHERE status = 'josh'
     ORDER BY id DESC;`
  );
  return res.json(rows);
}

    // ✅ RETIRED view (scrapped + stripped together)
    if (view === 'retired') {
      const { rows } = await pgQuery(
        `SELECT * FROM refurb_items
         WHERE status IN ('scrapped', 'stripped')
         ORDER BY id DESC;`
      );
      return res.json(rows);
    }

    // fallback (optional)
    const { rows } = await pgQuery(
      `SELECT * FROM refurb_items ORDER BY id DESC;`
    );
    res.json(rows);

  } catch (err) {
    console.error('Error fetching refurb items:', err);
    res.status(500).json({ error: 'Failed to fetch refurb items' });
  }
});


// Get one refurb + its detail record
app.get('/api/refurb/:id/detail', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    const { rows } = await pgQuery(
      `
      SELECT r.*,
             d.specs_cpu, d.specs_ram, d.specs_storage, d.specs_gpu, d.specs_screen,
             d.os_version, d.parts_needed, d.parts_cost, d.checklist, d.notes AS detail_notes, d.updated_at
      FROM refurb_items r
      LEFT JOIN refurb_details d ON d.refurb_id = r.id
      WHERE r.id = $1
      `,
      [id]
    );

    if (!rows[0]) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('refurb detail get error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Upsert (insert if missing, otherwise update) detail record
app.put('/api/refurb/:id/detail', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    const {
      specs_cpu = null,
      specs_ram = null,
      specs_storage = null,
      specs_gpu = null,
      specs_screen = null,
      os_version = null,
      parts_needed = null,
      parts_cost = 0,
      checklist = {},
      notes = null
    } = req.body || {};

    const { rows } = await pgQuery(
      `
      INSERT INTO refurb_details
        (refurb_id, specs_cpu, specs_ram, specs_storage, specs_gpu, specs_screen,
         os_version, parts_needed, parts_cost, checklist, notes, updated_at)
      VALUES
        ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,NOW())
      ON CONFLICT (refurb_id)
      DO UPDATE SET
        specs_cpu = EXCLUDED.specs_cpu,
        specs_ram = EXCLUDED.specs_ram,
        specs_storage = EXCLUDED.specs_storage,
        specs_gpu = EXCLUDED.specs_gpu,
        specs_screen = EXCLUDED.specs_screen,
        os_version = EXCLUDED.os_version,
        parts_needed = EXCLUDED.parts_needed,
        parts_cost = EXCLUDED.parts_cost,
        checklist = EXCLUDED.checklist,
        notes = EXCLUDED.notes,
        updated_at = NOW()
      RETURNING *;
      `,
      [
        id,
        specs_cpu,
        specs_ram,
        specs_storage,
        specs_gpu,
        specs_screen,
        os_version,
        parts_needed,
        Number(parts_cost) || 0,
        JSON.stringify(checklist || {}),
        notes
      ]
    );

    // also sync CPU back to refurb_items table
    if (specs_cpu !== undefined) {
      await pgQuery(
        `UPDATE refurb_items SET cpu = $2 WHERE id = $1`,
        [Number(id), specs_cpu]
      );
    }

    res.json(rows[0]);
  } catch (err) {
    console.error('refurb detail save error:', err);
    res.status(500).json({ error: err.message });
  }
});


app.post('/api/refurb', async (req, res) => {
  const {
    category,        // <-- from the form (V/M/L/H)
    sku,             // optional manual override
    serial,
    description,
    status,
    parts_status,
    cpu,
    supplier,
    cost,
    retail,
    notes,
    quantity,
  } = req.body || {};

  if (!description) {
    return res.status(400).json({ error: 'description is required' });
  }

  // If no SKU was supplied, auto-generate from category
  let skuNorm = null;
  if (typeof sku === 'string' && sku.trim()) {
    skuNorm = canonicalSku(sku);
  } else if (sku) {
    const coerced = String(sku).trim().toUpperCase();
    if (skuHasRetiredCPrefix(coerced)) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }
    skuNorm = coerced || null;
  }
  const prefix = typeof category === 'string'
    ? category.trim().toUpperCase()
    : String(category || '').trim().toUpperCase();

  if (skuHasRetiredCPrefix(skuNorm) || prefix.startsWith('C')) {
    return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
  }

  if (!skuNorm && !prefix) {
    return res.status(400).json({ error: 'category is required' });
  }

  try {
    const created = await withTransaction(async (client) => {
      const exec = (text, params) => client.query(text, params);

      let allocatedSku = skuNorm;
      if (!allocatedSku) {
        await exec(
          `SELECT pg_advisory_xact_lock(hashtext('stock-app:refurb-sku'), hashtext($1))`,
          [prefix]
        );
        allocatedSku = await getNextRefurbSkuPG(prefix, exec);
      }

      const query = `
      INSERT INTO refurb_items (
  sku, serial, description, status, parts_status, cpu,
  supplier, category, cost, retail, notes, quantity
)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)

      RETURNING *;
    `;

      const values = [
        allocatedSku,
        serial || null,
        description,
        status || 'refurb',
        parts_status || 'none',
        cpu || null,
        supplier || null,
        categoryFromSkuPrefix(allocatedSku) || categoryFromSkuPrefix(prefix) || 'laptop',
        cost ?? 0,
        retail ?? 0,
        notes || null,
        Number(quantity) || 1,
      ];

      const result = await exec(query, values);
      return result.rows[0];
    });

    res.json(created);
  } catch (err) {
    if (isRetiredCategoryCError(err)) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }
    console.error('Error creating refurb item:', err);
    res.status(500).json({ error: 'Failed to create refurb item' });
  }
});

app.get('/api/refurb/parts-needed-list', async (req, res) => {
  try {
    const { rows } = await pgQuery(
      `
      SELECT
        r.id,
        r.sku,
        r.description,
        r.parts_status,
        r.supplier,
        r.notes,
        COALESCE(d.parts_needed, '') AS parts_needed,
        COALESCE(d.parts_cost, 0) AS parts_cost
      FROM refurb_items r
      LEFT JOIN refurb_details d ON d.refurb_id = r.id
      WHERE ${partsNeededListWhereSql('r')}
      ORDER BY r.id DESC;
      `
    );

    res.json(rows);
  } catch (err) {
    console.error('Error fetching parts needed list:', err);
    res.status(500).json({ error: 'Failed to fetch parts needed list' });
  }
});


// Update refurb item + if marked complete, sync with products by SKU
app.put('/api/refurb/:id', async (req, res) => {
  const { id } = req.params;
  const bodyIn = req.body || {};
  const {
    status,
    parts_status,
    cpu,
    supplier,
    cost,
    notes,
    sku, // allow editing SKU from the table
    description,
    quantity, 

    // NEW (optional fields for category-specific views)
    category,
    colour,
    storage,
    controller,
  } = bodyIn;

  const retailProvided = Object.prototype.hasOwnProperty.call(bodyIn, 'retail');
  let retailValue = null;
  if (retailProvided) {
    const raw = bodyIn.retail;
    if (raw === null || raw === '') {
      retailValue = null;
    } else if (typeof raw === 'string' && raw.trim() === '') {
      retailValue = null;
    } else if (typeof raw === 'number' || typeof raw === 'string') {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        return res.status(400).json({ error: 'Retail must be a number or left blank' });
      }
      retailValue = n;
    } else {
      return res.status(400).json({ error: 'Retail must be a number or left blank' });
    }
  }

  let skuNorm = null;
  if (typeof sku === 'string' && sku.trim()) {
    skuNorm = canonicalSku(sku);
  } else if (sku) {
    const coerced = String(sku).trim().toUpperCase();
    if (skuHasRetiredCPrefix(coerced)) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }
    skuNorm = coerced || null;
  }

  const autoCat = skuNorm ? categoryFromSkuPrefix(skuNorm) : null;

// If frontend sent a category, keep it.
// If not, and we can infer from SKU, use inferred value.
const categoryToUse = (category ?? null) || autoCat;


  try {
    // 1) Get the existing refurb row so we know its previous status
    const existing = await pgQuery(
      'SELECT id, status, sku FROM refurb_items WHERE id = $1',
      [id]
    );

    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Refurb item not found' });
    }

    const existingRow = existing.rows[0];
    const oldStatus = existingRow.status;
    if (skuHasRetiredCPrefix(skuNorm)) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }
    const skuAfterUpdate = skuNorm || existingRow.sku;
    const requestedStatus = status ?? oldStatus;
    const wouldComplete =
      oldStatus !== 'complete' &&
      requestedStatus === 'complete' &&
      skuAfterUpdate;

    let retainedCProduct = null;
    if (wouldComplete && skuHasRetiredCPrefix(skuAfterUpdate)) {
      retainedCProduct = await getProductByCodePG(skuAfterUpdate);
      const cPlan = planRetiredCRefurbCompletion(
        skuAfterUpdate,
        retainedCProduct
      );
      if (cPlan.action === 'reject') {
        return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
      }
    }

    // 2) Update refurb row
        const query = `
      UPDATE refurb_items
      SET
        status       = COALESCE($1, status),
        parts_status = COALESCE($2, parts_status),
        cpu          = COALESCE($3, cpu),
        supplier     = COALESCE($4, supplier),
        cost         = COALESCE($5, cost),
        retail       = CASE WHEN $16::boolean THEN $6::numeric ELSE retail END,
        notes        = COALESCE($7, notes),
        sku          = COALESCE($8, sku),
        description  = COALESCE($9, description),


        category     = COALESCE($10, category),
        colour       = COALESCE($11, colour),
        storage      = COALESCE($12, storage),
        controller   = COALESCE($13, controller),
quantity     = COALESCE($14, quantity)
WHERE id = $15
RETURNING *;
    `;


        const values = [
      status ?? null,
      parts_status ?? null,
      cpu ?? null,
      supplier ?? null,
      cost ?? null,
      retailValue,
      notes ?? null,
      skuNorm ?? null,
      description ?? null,

      categoryToUse ?? null,
      colour ?? null,
      storage ?? null,
      controller ?? null,
      quantity ?? null,
      id,
      retailProvided,
    ];


    const result  = await pgQuery(query, values);
    const updated = result.rows[0];

    // keep refurb_details.specs_cpu synced with refurb_items.cpu
    if (cpu !== undefined && cpu !== null) {
      await pgQuery(
        `
        INSERT INTO refurb_details (refurb_id, specs_cpu, updated_at)
        VALUES ($1, $2, NOW())
        ON CONFLICT (refurb_id)
        DO UPDATE SET specs_cpu = EXCLUDED.specs_cpu, updated_at = NOW()
        `,
        [Number(id), cpu]
      );
    }

    const newStatus = updated.status;
    const skuToUse  = updated.sku;

    console.log('REFURB UPDATE', { id, oldStatus, newStatus, skuToUse });

    // 3) If status changed to 'complete' and we have a SKU, either:
    //    - bump existing product quantity
    //    - or create a new product with qty = 1
    if (
      oldStatus !== 'complete' &&
      newStatus === 'complete' &&
      skuToUse
    ) {
      try {
        if (retainedCProduct) {
          const bumped = await withTransaction(async (client) => {
            const exec = (text, params) => client.query(text, params);
            const { rows: lockedRows } = await exec(
              'SELECT * FROM products WHERE id = $1 FOR UPDATE',
              [retainedCProduct.id]
            );
            const locked = lockedRows[0];
            if (!locked) return null;
            const oldQty = Number(locked.quantity) || 0;
            const updatedRow = await adjustQtyPG(retainedCProduct.id, 1, exec);
            if (!updatedRow) return null;
            await recordListedQuantityIncreasePG(
              {
                sku: locked.sku,
                code: locked.code,
                oldQty,
                newQty: Number(updatedRow.quantity) || 0,
                listed: productIsAlreadyListed(locked),
                note: `Refurb complete #${id}`,
              },
              exec
            );
            return updatedRow;
          });
          if (!bumped) {
            console.error(
              'Failed to sync stock after refurb complete: product not found',
              retainedCProduct.id
            );
          } else {
            console.log(
              'Stock incremented by 1 for SKU',
              skuToUse,
              '→ product id',
              retainedCProduct.id,
              'new qty:',
              bumped.quantity
            );
          }
        } else {
          const existingProduct = await getProductByCodePG(skuToUse);

          if (existingProduct) {
            const bumped = await withTransaction(async (client) => {
              const exec = (text, params) => client.query(text, params);
              const { rows: lockedRows } = await exec(
                'SELECT * FROM products WHERE id = $1 FOR UPDATE',
                [existingProduct.id]
              );
              const locked = lockedRows[0];
              if (!locked) return null;
              const oldQty = Number(locked.quantity) || 0;
              const updatedRow = await adjustQtyPG(existingProduct.id, 1, exec);
              if (!updatedRow) return null;
              await recordListedQuantityIncreasePG(
                {
                  sku: locked.sku,
                  code: locked.code,
                  oldQty,
                  newQty: Number(updatedRow.quantity) || 0,
                  listed: productIsAlreadyListed(locked),
                  note: `Refurb complete #${id}`,
                },
                exec
              );
              return updatedRow;
            });
            if (!bumped) {
              console.error(
                'Failed to sync stock after refurb complete: product not found',
                existingProduct.id
              );
            } else {
              console.log(
                'Stock incremented by 1 for SKU',
                skuToUse,
                '→ product id',
                existingProduct.id,
                'new qty:',
                bumped.quantity
              );
            }
          } else {
            const data = {
              sku: skuToUse,
              name: updated.description || `Refurb item #${updated.id}`,
              notes: `Auto-created from refurb #${updated.id}`,
              on_ebay: 0,
              cost: Number(updated.cost) || 0,
              retail: Number(updated.retail) || 0,
              fees: 0,
              postage: 0,
              quantity: 1,
            };

            const created = await createProductPG(data);
            console.log('Created new product from refurb complete:', {
              id: created.id,
              sku: created.sku,
              quantity: created.quantity,
            });
          }
        }
      } catch (stockErr) {
        if (!retainedCProduct && isRetiredCategoryCError(stockErr)) {
          return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
        }
        console.error('Failed to sync stock after refurb complete:', stockErr);
        // Don't fail the refurb update if stock sync fails
      }
    }

    // 4) Return the updated refurb row
    res.json(updated);

  } catch (err) {
    if (isRetiredCategoryCError(err)) {
      return res.status(400).json({ error: RETIRED_CATEGORY_C_ERROR });
    }
    console.error('Error updating refurb:', err);
    res.status(500).json({ error: 'Failed to update refurb item' });
  }
});


// Delete a refurb item
app.delete('/api/refurb/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pgQuery(
      'DELETE FROM refurb_items WHERE id = $1',
      [id]
    );
    res.json({ deleted: result.rowCount > 0 });
  } catch (err) {
    console.error('Error deleting refurb item:', err);
    res.status(500).json({ error: 'Failed to delete refurb item' });
  }
});


/* ---------- API: Trade-ins ---------- */

// List trade-ins
app.get('/api/tradein', async (req, res) => {
  try {
    const { rows } = await pgQuery(
      'SELECT * FROM trade_ins ORDER BY id DESC;'
    );
    res.json(rows);
  } catch (err) {
    console.error('Error fetching trade-ins:', err);
    res.status(500).json({ error: 'Failed to fetch trade-ins' });
  }
});

// Update a trade-in (and sync customer details if linked)
app.put('/api/tradein/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    const {
      customer_name = null,
      customer_phone = null,
      customer_address = null,
      serial = null,
      device_desc = null,
      valuation = null,
      agreed_value = null,
    } = req.body || {};

    // Get existing trade-in (to see customer_id)
    const { rows: existingRows } = await pgQuery(
      `SELECT * FROM trade_ins WHERE id = $1`,
      [id]
    );
    const existing = existingRows[0];
    if (!existing) return res.status(404).json({ error: 'not found' });

    // Update customer record if linked
    if (existing.customer_id) {
      await pgQuery(
        `
        UPDATE customers
        SET
          name    = COALESCE($1, name),
          phone   = COALESCE($2, phone),
          address = COALESCE($3, address),
          updated_at = NOW()
        WHERE id = $4
        `,
        [
          customer_name ? String(customer_name).trim() : null,
          customer_phone != null ? String(customer_phone).trim() : null,
          customer_address != null ? String(customer_address).trim() : null,
          Number(existing.customer_id),
        ]
      );
    }

    // Update trade_in row
    const { rows } = await pgQuery(
      `
      UPDATE trade_ins
      SET
        customer_name    = COALESCE($1, customer_name),
        customer_phone   = COALESCE($2, customer_phone),
        customer_address = COALESCE($3, customer_address),
        serial           = COALESCE($4, serial),
        device_desc      = COALESCE($5, device_desc),
        valuation        = COALESCE($6, valuation),
        agreed_value     = COALESCE($7, agreed_value)
      WHERE id = $8
      RETURNING *;
      `,
      [
        customer_name ? String(customer_name).trim() : null,
        customer_phone != null ? String(customer_phone).trim() : null,
        customer_address != null ? String(customer_address).trim() : null,
        serial != null ? String(serial).trim() : null,
        device_desc != null ? String(device_desc).trim() : null,
        valuation == null ? null : Number(valuation),
        agreed_value == null ? null : Number(agreed_value),
        id
      ]
    );

    res.json(rows[0]);
  } catch (err) {
    console.error('Error updating trade-in:', err);
    res.status(500).json({ error: err.message });
  }
});

// Delete a trade-in
app.delete('/api/tradein/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    const { rows } = await pgQuery(
      `DELETE FROM trade_ins WHERE id = $1 RETURNING id;`,
      [id]
    );

    if (!rows[0]) return res.status(404).json({ error: 'not found' });
    res.json({ deleted: true });
  } catch (err) {
    console.error('Error deleting trade-in:', err);
    res.status(500).json({ error: err.message });
  }
});

// Create trade-in + auto-create refurb item
app.post('/api/tradein', receiveSingle(imageUpload, 'id_image'), async (req, res) => {
  try {
    let imageRecord = null;
    if (req.file) {
      try {
        imageRecord = imageRecordFromUpload(req.file);
      } catch (imageErr) {
        const statusCode = imageErr && imageErr.statusCode ? imageErr.statusCode : 400;
        const message = imageErr && imageErr.statusCode
          ? imageErr.message
          : 'Upload was rejected.';
        return res.status(statusCode).json({ error: message });
      }
    }
    const {
      customer_id, 
      customer_name,
      customer_phone,
      customer_email,
      customer_address,
      serial,
      device_desc,
      valuation,
      agreed_value,
      create_refurb,  // "on" when checkbox ticked
      category,       // V/L/M/T/H/K prefix when creating a refurb
    } = req.body || {};

    const wantsRefurb = create_refurb === 'on' || create_refurb === 'true' || create_refurb === '1';
    const allowedPrefixes = new Set(['V', 'L', 'M', 'T', 'H', 'K']);
    let refurbPrefix = null;
    if (wantsRefurb) {
      refurbPrefix = String(category || '').trim().toUpperCase();
      if (!allowedPrefixes.has(refurbPrefix)) {
        return res.status(400).json({
          error: 'Refurb category is required and must be one of V, L, M, T, H, K',
        });
      }
    }

    if (!customer_id && !customer_name) {
      return res.status(400).json({ error: 'Customer name is required' });
    }
    if (!device_desc) {
      return res.status(400).json({
        error: 'Customer (name or selected customer) and device description are required',
      });
    }

    const valuationNum = valuation ? Number(valuation) : null;
    const agreedNum    = agreed_value ? Number(agreed_value) : null;
    const idImagePath = imageRecord ? imageRecord.publicPath : null;
    const existingCustId = customer_id ? Number(customer_id) : null;

    const tradeRow = await withTransaction(async (client) => {
      const exec = (text, params) => client.query(text, params);
      if (imageRecord) await insertCustomerIdImage(client, imageRecord);

      let custId = existingCustId;

      if (custId) {
        const { rows } = await exec('SELECT * FROM customers WHERE id = $1', [custId]);
        if (!rows[0]) {
          const err = new Error('customer not found');
          err.statusCode = 400;
          throw err;
        }
      } else {
        if (!customer_name) {
          const err = new Error('Customer name is required');
          err.statusCode = 400;
          throw err;
        }

        const { rows } = await exec(
          `
          INSERT INTO customers (name, phone, email, address)
          VALUES ($1,$2,$3, $4)
          RETURNING id;
          `,
          [
            String(customer_name).trim(),
            customer_phone || null,
            customer_email || null,
            customer_address || null,
          ]
        );
        custId = rows[0].id;
      }

      if (idImagePath && custId) {
        await exec(
          `UPDATE customers SET id_image_path = $1, updated_at = NOW() WHERE id = $2`,
          [idImagePath, custId]
        );
      }

      let refurbId = null;

      if (wantsRefurb) {
        await exec(
          `SELECT pg_advisory_xact_lock(hashtext('stock-app:refurb-sku'), hashtext($1))`,
          [refurbPrefix]
        );

        const skuNorm = await getNextRefurbSkuPG(refurbPrefix, exec);
        const storedCategory = categoryFromSkuPrefix(skuNorm) || categoryFromSkuPrefix(refurbPrefix);
        if (!storedCategory) {
          const err = new Error(
            'Refurb category is required and must be one of V, L, M, T, H, K'
          );
          err.statusCode = 400;
          throw err;
        }

        const refurbNotes = `Trade-in from ${customer_name}${agreedNum != null ? `, agreed £${agreedNum}` : ''}`;
        const refurbCost  = agreedNum != null ? agreedNum : (valuationNum || 0);

        const refurbRes = await exec(
          `
          INSERT INTO refurb_items (
            sku, serial, description, status, parts_status,
            supplier, category, cost, retail, notes
          )
          VALUES ($1, $2, $3, 'refurb', 'none', 'Trade-in', $4, $5, NULL, $6)
          RETURNING id;
          `,
          [skuNorm, serial || null, device_desc, storedCategory, refurbCost, refurbNotes]
        );

        refurbId = refurbRes.rows[0]?.id || null;
      }

      const tradeRes = await exec(
        `
        INSERT INTO trade_ins (
          customer_id,
          customer_name, customer_phone, customer_email, customer_address,
          serial, device_desc, valuation, agreed_value,
          id_image_path, refurb_id
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        RETURNING *;
        `,
        [
          custId,
          customer_name,
          customer_phone || null,
          customer_email || null,
          customer_address || null,
          serial || null,
          device_desc,
          valuationNum,
          agreedNum,
          idImagePath,
          refurbId,
        ]
      );

      const created = tradeRes.rows[0];
      if (imageRecord) {
        await linkCustomerIdImage(client, imageRecord.storedName, {
          customerId: custId,
          tradeInId: created.id,
        });
      }
      return created;
    });

    res.status(201).json(tradeRow);
  } catch (err) {
    if (err && err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    console.error('Error creating trade-in.');
    res.status(500).json({ error: 'Failed to create trade-in' });
  } finally {
    await discardRequestUpload(req);
    if (req.file) req.file.buffer = null;
  }
});


/* ---------- API: Stock ops ---------- */

function stockStatusError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const PG_INTEGER_MAX = 2147483647;

function parseWholeInteger(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value > PG_INTEGER_MAX) return null;
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[0-9]+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n > PG_INTEGER_MAX) return null;
    return n;
  }
  return null;
}

function parsePositiveWholeQuantity(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = parseWholeInteger(value);
  if (n === null || n < 1) return null;
  return n;
}

function parseNonNegativeWholeQuantity(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = parseWholeInteger(value);
  if (n === null || n < 0) return null;
  return n;
}

function sendStockError(res, err, logLabel, fallbackMessage) {
  if (err && (err.statusCode === 400 || err.statusCode === 404 || err.statusCode === 409)) {
    return res.status(err.statusCode).json({ error: err.message });
  }
  console.error(logLabel, err);
  return res.status(500).json({ error: fallbackMessage });
}

async function resolveUniqueStockProduct(code, exec) {
  const matches = await findProductsBySkuOrCodePG(code, exec);
  if (matches.length === 0) {
    throw stockStatusError(404, 'product not found');
  }
  if (matches.length > 1) {
    throw stockStatusError(
      409,
      'Identifier matches multiple products; use the exact SKU'
    );
  }
  return matches[0];
}

app.post('/api/stock/in', async (req, res) => {
  try {
    const { sku, barcode, qty } = req.body || {};
    const code = String(sku || barcode || '').trim().toUpperCase();

    if (!code) {
      return res.status(400).json({ error: 'sku or barcode is required' });
    }

    const amount = parsePositiveWholeQuantity(qty);
    if (amount === null) {
      return res.status(400).json({ error: 'quantity must be a positive whole number' });
    }

    const updated = await withTransaction(async (client) => {
      const exec = (text, params) => client.query(text, params);
      const product = await resolveUniqueStockProduct(code, exec);
      const { rows: lockedRows } = await exec(
        'SELECT * FROM products WHERE id = $1 FOR UPDATE',
        [product.id]
      );
      const locked = lockedRows[0];
      if (!locked) {
        throw stockStatusError(404, 'product not found');
      }

      const oldQty = Number(locked.quantity) || 0;
      const { rows } = await exec(
        `
        UPDATE products
        SET quantity = COALESCE(quantity, 0) + $1
        WHERE id = $2
        RETURNING *;
        `,
        [amount, locked.id]
      );

      const row = rows[0];
      if (!row) {
        throw stockStatusError(404, 'product not found');
      }

      const newQty = Number(row.quantity) || 0;

      if (oldQty === 0 && newQty > 0) {
        await setEbayStatus(product.id, 'ready_to_list', exec);
      }

      await recordListedQuantityIncreasePG(
        {
          sku: locked.sku,
          code: locked.code || code,
          oldQty,
          newQty,
          listed: productIsAlreadyListed(locked),
          note: 'Stock IN via scanner',
        },
        exec
      );

      return row;
    });

    res.json(updated);
  } catch (err) {
    sendStockError(res, err, 'PG stock/in error:', 'Failed to add stock');
  }
});


// Stock OUT by barcode / SKU, log sale (Postgres)
app.post('/api/stock/out', async (req, res) => {
  try {
    const {
      sku,
      barcode,
      qty,
      channel = 'manual',
      order_ref = null,
      note = null,
    } = req.body || {};

    const code = String(sku || barcode || '').trim().toUpperCase();
    if (!code) {
      return res.status(400).json({ error: 'sku or barcode is required' });
    }

    const amount = parsePositiveWholeQuantity(qty);
    if (amount === null) {
      return res.status(400).json({ error: 'quantity must be a positive whole number' });
    }

    const updated = await withTransaction(async (client) => {
      const exec = (text, params) => client.query(text, params);
      const product = await resolveUniqueStockProduct(code, exec);

      const { rows } = await exec(
        `
        UPDATE products
        SET quantity = COALESCE(quantity, 0) - $1
        WHERE id = $2
          AND COALESCE(quantity, 0) >= $1
        RETURNING *;
        `,
        [amount, product.id]
      );

      const row = rows[0];
      if (!row) {
        throw stockStatusError(400, 'insufficient stock');
      }

      await insertSalePG(
        {
          product_id: product.id,
          sku: product.sku,
          quantity: amount,
          unit_cost: product.cost || 0,
          unit_retail: product.retail || 0,
          fees: product.fees || 0,
          postage: product.postage || 0,
          channel,
          order_ref,
          note,
        },
        exec
      );

      const newQty = Number(row.quantity) || 0;
      if (newQty === 0 && Number(product.on_ebay) === 1) {
        await setEbayStatus(product.id, 'not_listed', exec);
      }

      return row;
    });

    res.json(updated);
  } catch (err) {
    sendStockError(res, err, 'PG stock/out error:', 'Failed to remove stock');
  }
});


// Stock TAKE (set quantity exactly) – Postgres
app.post('/api/stock/take', async (req, res) => {
  try {
    const { sku, barcode, qty } = req.body || {};
    const code = String(sku || barcode || '').trim().toUpperCase();
    if (!code) {
      return res.status(400).json({ error: 'sku or barcode is required' });
    }

    const counted = parseNonNegativeWholeQuantity(qty);
    if (counted === null) {
      return res.status(400).json({ error: 'quantity must be a whole number of zero or more' });
    }

    const updated = await withTransaction(async (client) => {
      const exec = (text, params) => client.query(text, params);
      const product = await resolveUniqueStockProduct(code, exec);

      const { rows: lockedRows } = await exec(
        `SELECT * FROM products WHERE id = $1 FOR UPDATE`,
        [product.id]
      );
      const locked = lockedRows[0];
      if (!locked) {
        throw stockStatusError(404, 'product not found');
      }

      const oldQty = Number(locked.quantity) || 0;

      const { rows } = await exec(
        `
        UPDATE products
        SET quantity = $1
        WHERE id = $2
        RETURNING *;
        `,
        [counted, locked.id]
      );

      const row = rows[0];
      if (!row) {
        throw stockStatusError(404, 'product not found');
      }

      const newQty = Number(row.quantity) || 0;

      if (oldQty === 0 && newQty > 0) {
        await setEbayStatus(product.id, 'ready_to_list', exec);
      } else if (oldQty > 0 && newQty === 0) {
        await setEbayStatus(product.id, 'not_listed', exec);
      }

      await recordListedQuantityIncreasePG(
        {
          sku: locked.sku,
          code: locked.code || code,
          oldQty,
          newQty,
          listed: productIsAlreadyListed(locked),
          note: 'Stock take adjustment',
        },
        exec
      );

      return row;
    });

    res.json(updated);
  } catch (err) {
    sendStockError(res, err, 'PG stock/take error:', 'Failed to set stock count');
  }
});



/* ---------- API: Sales list (Postgres) ---------- */
app.get('/api/sales', async (req, res) => {
  try {
    const rows = await listSalesPG();
    res.json(rows);
  } catch (err) {
    console.error('PG listSales error:', err);
    res.status(500).json({ error: err.message });
  }
});


/* ========= Reports ========= */

function fmt(n) {
  return Number(n || 0).toLocaleString('en-GB', { style: 'currency', currency: 'GBP' });
}
function esc(s='') {
  return String(s).replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}
function dateRangeFromQuery(q) {
  const tz = new Date().toLocaleString('en-GB', { timeZoneName: 'short' }).split(' ').pop();
  const today = new Date();
  const d = (x) => x.toISOString().slice(0,10);
  const from = q.from || d(today);
  const to   = q.to   || from;
  return {
    fromDate: from,
    toDate: to,
    fromTs: `${from} 00:00:00`,
    toTs:   `${to} 23:59:59`,
    label: from === to ? from : `${from} → ${to}`,
    tz
  };
}

/* API: stock report data */
/* API: stock report data (Postgres) */
app.get('/api/reports/stock', async (req, res) => {
  try {
    const { rows } = await pgQuery(`
      SELECT id, sku, name, on_ebay, cost, retail, fees, postage, quantity,
             quantity * cost   AS value_cost,
             quantity * retail AS value_retail,
             quantity * (retail - cost - fees - postage) AS potential_profit
      FROM products
      ORDER BY sku ASC
    `);

    const { rows: totalRows } = await pgQuery(`
      SELECT
        SUM(quantity)                       AS qty_total,
        SUM(quantity * cost)                AS total_cost_value,
        SUM(quantity * retail)              AS total_retail_value,
        SUM(quantity * (retail - cost - fees - postage)) AS total_potential_profit
      FROM products
    `);

    const totals = totalRows[0] || {
      qty_total: 0,
      total_cost_value: 0,
      total_retail_value: 0,
      total_potential_profit: 0,
    };

    res.json({ rows, totals });
  } catch (err) {
    console.error('PG stock report error:', err);
    res.status(500).json({ error: err.message });
  }
});


/* Printable cash reconciliation */
app.get('/report/cash', async (req, res) => {
  const dr = dateRangeFromQuery(req.query);

  try {
    const { rows } = await pgQuery(
      `
      SELECT channel, sku, quantity, unit_cost, unit_retail, fees, postage, created_at
      FROM sales
      WHERE created_at BETWEEN $1 AND $2
      ORDER BY created_at, channel, sku
      `,
      [dr.fromTs, dr.toTs]
    );

    const { rows: byChannel } = await pgQuery(
      `
      SELECT channel,
             SUM(quantity)                       AS qty,
             SUM(unit_retail * quantity)         AS revenue,
             SUM(unit_cost   * quantity)         AS cost,
             SUM(fees        * quantity)         AS fees,
             SUM(postage     * quantity)         AS postage
      FROM sales
      WHERE created_at BETWEEN $1 AND $2
      GROUP BY channel
      ORDER BY channel
      `,
      [dr.fromTs, dr.toTs]
    );

    const { rows: totalsRows } = await pgQuery(
      `
      SELECT
        SUM(quantity)                   AS qty,
        SUM(unit_retail * quantity)     AS revenue,
        SUM(unit_cost   * quantity)     AS cost,
        SUM(fees        * quantity)     AS fees,
        SUM(postage     * quantity)     AS postage
      FROM sales
      WHERE created_at BETWEEN $1 AND $2
      `,
      [dr.fromTs, dr.toTs]
    );

    const totals = totalsRows[0] || {
      qty: 0,
      revenue: 0,
      cost: 0,
      fees: 0,
      postage: 0,
    };

    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8"/>
  <title>Cash Reconciliation</title>
  <style>
    body{font:14px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif;margin:24px}
    h1{margin:0 0 4px}
    .meta{color:#555;margin:0 0 16px}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px}
    table{width:100%;border-collapse:collapse}
    th,td{border:1px solid #ddd;padding:6px 8px}
    th{background:#f6f6f6;text-align:left}
    tfoot td{font-weight:600;background:#fafafa}
    .right{text-align:right}
    .mono{font-family:ui-monospace,Menlo,Consolas,monospace}
    @media print { .no-print{display:none} body{margin:0} }
  </style>
</head>
<body>
  <div class="no-print" style="margin-bottom:12px">
    <button onclick="window.print()">Print</button>
  </div>
  <h1>Cash Reconciliation</h1>
  <p class="meta">Range: ${esc(dr.label)} (${esc(dr.tz)}) — Generated ${esc(new Date().toLocaleString())}</p>

  <div class="grid">
    <table>
      <thead><tr><th>Channel</th><th class="right">Qty</th><th class="right">Revenue</th><th class="right">Fees</th><th class="right">Postage</th><th class="right">Cost</th><th class="right">Net</th></tr></thead>
      <tbody>
        ${byChannel.map(r=>{
          const net = (r.revenue||0)-(r.cost||0)-(r.fees||0)-(r.postage||0);
          return `<tr>
            <td>${esc(r.channel||'–')}</td>
            <td class="right">${r.qty||0}</td>
            <td class="right">${fmt(r.revenue)}</td>
            <td class="right">${fmt(r.fees)}</td>
            <td class="right">${fmt(r.postage)}</td>
            <td class="right">${fmt(r.cost)}</td>
            <td class="right">${fmt(net)}</td>
          </tr>`;
        }).join('')}
      </tbody>
      <tfoot>
        <tr>
          <td>Totals</td>
          <td class="right">${totals.qty||0}</td>
          <td class="right">${fmt(totals.revenue)}</td>
          <td class="right">${fmt(totals.fees)}</td>
          <td class="right">${fmt(totals.postage)}</td>
          <td class="right">${fmt(totals.cost)}</td>
          <td class="right">${fmt((totals.revenue||0)-(totals.cost||0)-(totals.fees||0)-(totals.postage||0))}</td>
        </tr>
      </tfoot>
    </table>

    <table>
      <thead><tr><th>Time</th><th>Channel</th><th>SKU</th><th class="right">Qty</th><th class="right">Retail</th><th class="right">Cost</th><th class="right">Fees</th><th class="right">Postage</th><th class="right">Line Net</th></tr></thead>
      <tbody>
        ${rows.map(r=>{
          const net = (r.unit_retail*r.quantity) -
                      (r.unit_cost*r.quantity) -
                      (r.fees*r.quantity) -
                      (r.postage*r.quantity);
          return `<tr>
            <td>${esc(r.created_at.toISOString().slice(0,16))}</td>
            <td>${esc(r.channel||'–')}</td>
            <td class="mono">${esc(r.sku||'')}</td>
            <td class="right">${r.quantity}</td>
            <td class="right">${fmt(r.unit_retail*r.quantity)}</td>
            <td class="right">${fmt(r.unit_cost*r.quantity)}</td>
            <td class="right">${fmt(r.fees*r.quantity)}</td>
            <td class="right">${fmt(r.postage*r.quantity)}</td>
            <td class="right">${fmt(net)}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
  </div>

  <p class="meta">Note: fees & postage are treated as per-unit in this report (multiplied by quantity).</p>
</body>
</html>`;
    res.type('html').send(html);
  } catch (err) {
    console.error('PG cash report error:', err);
    res.status(500).send('Error generating report');
  }
});

// Search customers (simple search)
app.get('/api/customers', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) {
      const { rows } = await pgQuery(`SELECT * FROM customers ORDER BY id DESC LIMIT 50;`);
      return res.json(rows);
    }

    const like = `%${q}%`;
    const { rows } = await pgQuery(
      `
      SELECT *
      FROM customers
      WHERE name ILIKE $1 OR phone ILIKE $1 OR email ILIKE $1 OR address ILIKE $1
      ORDER BY id DESC
      LIMIT 50;
      `,
      [like]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create a customer
app.post('/api/customers', async (req, res) => {
  try {
    const { name, phone = null, address = null, notes = null } = req.body || {};
if (clientSentIdImagePath(req.body)) {
  return res.status(400).json({ error: 'ID image path cannot be set from this request.' });
}
if (!name) return res.status(400).json({ error: 'name is required' });

const { rows } = await pgQuery(
  `
  INSERT INTO customers (name, phone, address, notes)
  VALUES ($1,$2,$3,$4)
  RETURNING *;
  `,
  [String(name).trim(), phone, address, notes]
);

res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update a customer
app.put('/api/customers/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });

    if (clientSentIdImagePath(req.body)) {
      return res.status(400).json({ error: 'ID image path cannot be set from this request.' });
    }
    const { name, phone, email, notes } = req.body || {};

    const { rows } = await pgQuery(
      `
      UPDATE customers
      SET
        name = COALESCE($1, name),
        phone = COALESCE($2, phone),
        email = COALESCE($3, email),
        notes = COALESCE($4, notes),
        updated_at = NOW()
      WHERE id = $5
      RETURNING *;
      `,
      [name ?? null, phone ?? null, email ?? null, notes ?? null, id]
    );

    if (!rows[0]) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/backup/download', async (req, res) => {
  try {
    const tables = [
      'products',
      'refurb_items',
      'refurb_details',
      'sales',
      'trade_ins',
      'customers',
      'ebay_updates'
    ];

    function csvEscape(value) {
      if (value === null || value === undefined) return '';
      const str = String(value);
      if (str.includes(',') || str.includes('"') || str.includes('\n')) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    }

    function rowsToCsv(rows) {
      if (!rows || rows.length === 0) return '';

      const headers = Object.keys(rows[0]);

      const csvRows = [
        headers.join(','),
        ...rows.map(row =>
          headers.map(header => csvEscape(row[header])).join(',')
        )
      ];

      return csvRows.join('\n');
    }

    const date = new Date().toISOString().slice(0, 10);
    const filename = `stock-app-backup-${date}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const archive = archiver('zip', { zlib: { level: 9 } });

    archive.on('error', err => {
      throw err;
    });

    archive.pipe(res);

    for (const table of tables) {
      const { rows } = await pgQuery(`SELECT * FROM ${table}`);
      const csv = rowsToCsv(rows);
      archive.append(csv, { name: `${table}.csv` });
    }

    await archive.finalize();

  } catch (err) {
    console.error('CSV backup error:', err);
    res.status(500).json({ error: err.message });
  }
});

async function createCsvBackupBuffer() {
  const tables = [
    'products',
    'refurb_items',
    'refurb_details',
    'sales',
    'trade_ins',
    'customers',
    'ebay_updates'
  ];

  function csvEscape(value) {
    if (value === null || value === undefined) return '';
    const str = String(value);
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  function rowsToCsv(rows) {
    if (!rows || rows.length === 0) return '';
    const headers = Object.keys(rows[0]);
    return [
      headers.join(','),
      ...rows.map(row => headers.map(h => csvEscape(row[h])).join(','))
    ].join('\n');
  }

  return new Promise(async (resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 9 } });
    const chunks = [];

    archive.on('data', chunk => chunks.push(chunk));
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));

    for (const table of tables) {
      const { rows } = await pgQuery(`SELECT * FROM ${table}`);
      archive.append(rowsToCsv(rows), { name: `${table}.csv` });
    }

    archive.finalize();
  });
}

app.get('/api/backup/status', async (req, res) => {
  try {
    const { rows } = await pgQuery(`
      SELECT
        id,
        filename,
        created_at,
        pg_size_pretty(octet_length(file_data)) AS size
      FROM backup_files
      ORDER BY created_at DESC
      LIMIT 1;
    `);

    if (!rows[0]) {
      return res.json({
        hasBackup: false,
        latest: null,
      });
    }

    res.json({
      hasBackup: true,
      latest: rows[0],
    });
  } catch (err) {
    console.error('backup status error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/backup/run', async (req, res) => {
  try {
    const date = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `stock-app-backup-${date}.zip`;

    const buffer = await createCsvBackupBuffer();

    const { rows } = await pgQuery(
      `
      INSERT INTO backup_files (filename, file_data)
      VALUES ($1, $2)
      RETURNING id, filename, created_at;
      `,
      [filename, buffer]
    );

    res.json({ ok: true, backup: rows[0] });
  } catch (err) {
    console.error('manual backup error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/backup/latest', async (req, res) => {
  try {
    const { rows } = await pgQuery(`
      SELECT id, filename, file_data
      FROM backup_files
      ORDER BY created_at DESC
      LIMIT 1;
    `);

    if (!rows[0]) return res.status(404).json({ error: 'No backups found' });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${rows[0].filename}"`
    );

    res.send(rows[0].file_data);
  } catch (err) {
    console.error('latest backup download error:', err);
    res.status(500).json({ error: err.message });
  }
});

cron.schedule('0 23 * * *', async () => {
  try {
    console.log('[backup] Daily CSV backup started');

    const date = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `stock-app-backup-${date}.zip`;
    const buffer = await createCsvBackupBuffer();

    await pgQuery(
      `
      INSERT INTO backup_files (filename, file_data)
      VALUES ($1, $2);
      `,
      [filename, buffer]
    );

    console.log('[backup] Daily CSV backup saved:', filename);
  } catch (err) {
    console.error('[backup] Daily CSV backup failed:', err);
  }
});

app.post('/api/backup/preview', receiveSingle(backupUpload, 'backup_zip'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    await assertZipUpload(req.file);

    const zip = new AdmZip(req.file.path);

    const tables = [
      'products',
      'refurb_items',
      'refurb_details',
      'sales',
      'trade_ins',
      'customers',
      'ebay_updates'
    ];

    const result = {};

    for (const table of tables) {
      const entry = zip.getEntry(`${table}.csv`);

      if (!entry) {
        result[table] = { rows: 0 };
        continue;
      }

      const csvText = entry.getData().toString('utf8').trim();

      if (!csvText) {
        result[table] = { rows: 0 };
        continue;
      }

      const records = parse(csvText, {
        columns: true,
        skip_empty_lines: true,
      });

      result[table] = {
        rows: records.length
      };
    }

    res.json({
      ok: true,
      preview: result
    });

  } catch (err) {
    console.error('preview error');
    const statusCode = err && err.statusCode ? err.statusCode : 500;
    res.status(statusCode).json({
      error: statusCode === 400 ? err.message : 'Could not preview the backup.',
    });
  } finally {
    await discardRequestUpload(req);
  }
});

app.post('/api/backup/restore', receiveSingle(backupUpload, 'backup_zip'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No backup file uploaded' });
    }
    await assertZipUpload(req.file);

    const confirm = String(req.body.confirm || '').toLowerCase();

    if (confirm !== 'restore') {
      return res.status(400).json({
        error: 'Restore not confirmed. Type restore to continue.'
      });
    }

    const zip = new AdmZip(req.file.path);

    const restoreOrder = [
      'customers',
      'products',
      'refurb_items',
      'refurb_details',
      'sales',
      'trade_ins',
      'ebay_updates'
    ];

    function cleanValue(value) {
      if (value === '') return null;
      if (value === undefined) return null;
      return value;
    }

    await pgQuery('BEGIN');

    try {
      await pgQuery(`
        TRUNCATE TABLE
          ebay_updates,
          sales,
          trade_ins,
          refurb_details,
          refurb_items,
          products,
          customers
        RESTART IDENTITY CASCADE;
      `);

      for (const table of restoreOrder) {
        const entry = zip.getEntry(`${table}.csv`);
        if (!entry) continue;

        const csvText = entry.getData().toString('utf8').trim();
        if (!csvText) continue;

        const records = parse(csvText, {
          columns: true,
          skip_empty_lines: true,
        });

        if (records.length === 0) {
  throw new Error(`Backup file for ${table} is empty`);
}

        for (const row of records) {
          const columns = Object.keys(row);
          const values = columns.map(col => cleanValue(row[col]));

          const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
          const columnNames = columns.map(col => `"${col}"`).join(', ');

          await pgQuery(
            `
            INSERT INTO ${table} (${columnNames})
            VALUES (${placeholders});
            `,
            values
          );
        }
      }

      await pgQuery('COMMIT');

      res.json({
        ok: true,
        message: 'Backup restored successfully'
      });

    } catch (err) {
      await pgQuery('ROLLBACK');
      throw err;
    }

  } catch (err) {
    console.error('restore backup error');
    const statusCode = err && err.statusCode ? err.statusCode : 500;
    const safeMessage = err && typeof err.message === 'string' && !err.message.includes('/')
      ? err.message
      : 'Could not restore the backup.';
    res.status(statusCode).json({
      error: statusCode === 400 ? err.message : safeMessage,
    });
  } finally {
    await discardRequestUpload(req);
  }
});


// ---- START SERVER ----
const PORT = process.env.PORT || 4100;

// 1) Verify Postgres schema without mutating it
await assertSchema();

// Workbook-testing guard. Inactive unless STOCKTAKE_TEST_DATABASE is set,
// so normal and production startup are unchanged.
const stocktakeTestDatabase = String(process.env.STOCKTAKE_TEST_DATABASE || '').trim();
if (stocktakeTestDatabase) {
  if (stocktakeTestDatabase === 'railway') {
    console.error('Refusing to start: the testing database cannot be named railway.');
    process.exit(1);
  }
  const identity = await pgQuery('SELECT current_database() AS name');
  const connected = identity.rows[0] ? String(identity.rows[0].name) : '';
  if (!connected || connected === 'railway' || connected !== stocktakeTestDatabase) {
    console.error('Refusing to start: connected database does not match the testing database.');
    process.exit(1);
  }
  console.log(`[stocktake-test] Connected database verified: ${connected}`);
}

// 2) Start the server
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});



