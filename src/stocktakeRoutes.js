import path from 'node:path';
import multer from 'multer';
import { stocktakeAuthFailure } from './stocktakeAuth.js';
import { parseStocktakeWorkbook } from './stocktakeWorkbook.js';
import {
  buildStocktakePlan,
  inReconciliationScope,
  normaliseProduct,
  selectChanges,
  snapshotOf,
  stockTotals,
} from './stocktakePlan.js';
import { stocktakeError } from './stocktakeApply.js';
import {
  confirmStocktake,
  getReconciliation,
  insertStocktakePreview,
  listReconciliations,
} from './stocktakeConfirm.js';
import { workbookChecksum } from './stocktakePreviewStore.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

const PRODUCT_SQL = `
  SELECT id, sku, code, name, notes, quantity, retail, cost, fees, postage, postage_group,
         on_ebay, ebay_status
    FROM products
   ORDER BY id
`;

function publicPlan(plan) {
  return {
    errors: plan.errors,
    changes: plan.changes,
    reviews: plan.reviews,
    coverage: plan.coverage,
    counts: plan.counts,
    auctionSupported: plan.auctionSupported,
    auctionLimitation: plan.auctionLimitation,
  };
}

function sendFailure(res, error) {
  if (error && error.expose) {
    res.status(error.statusCode || 400).json({ error: error.message });
    return;
  }
  if (error && error.code === 'LIMIT_FILE_SIZE') {
    res.status(400).json({ error: 'The workbook is larger than 20MB.' });
    return;
  }
  console.error('stocktake reconciliation failed', error);
  res.status(500).json({ error: 'Stocktake reconciliation failed. Nothing was saved.' });
}

function requireUser(req, res) {
  const failure = stocktakeAuthFailure(req);
  if (failure) {
    res.status(failure.statusCode).json({ error: failure.error });
    return null;
  }
  return req.authenticatedBasicUser;
}

export function registerStocktakeRoutes(app, { publicDir, query, withTransaction }) {
  app.get('/stocktake/reconcile', (req, res) => {
    if (!requireUser(req, res)) return;
    res.sendFile(path.join(publicDir, 'stocktake-reconcile.html'));
  });

  app.get('/api/stocktake/reconcile/history', async (req, res) => {
    const username = requireUser(req, res);
    if (!username) return;
    try {
      const rows = await listReconciliations(query, username);
      res.json({ reconciliations: rows });
    } catch (error) {
      sendFailure(res, error);
    }
  });

  app.get('/api/stocktake/reconcile/preview/current', async (req, res) => {
    const username = requireUser(req, res);
    if (!username) return;
    try {
      const { rows } = await query(
        `SELECT id, filename, created_at, expires_at, plan, baseline
           FROM stocktake_previews
          WHERE username = $1
            AND status = 'pending'
            AND expires_at > NOW()
          ORDER BY created_at DESC
          LIMIT 1`,
        [username],
      );
      const row = rows[0];
      if (!row) {
        res.json({ preview: null });
        return;
      }
      const plan = row.plan || {};
      res.json({
        previewId: row.id,
        filename: row.filename,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        plan: publicPlan(plan),
        baseline: row.baseline || [],
        canConfirm: (plan.errors || []).length === 0,
      });
    } catch (error) {
      sendFailure(res, error);
    }
  });

  app.get('/api/stocktake/reconcile/history/:id', async (req, res) => {
    const username = requireUser(req, res);
    if (!username) return;
    try {
      const row = await getReconciliation(query, username, req.params.id);
      if (!row) {
        res.status(404).json({ error: 'That reconciliation report was not found.' });
        return;
      }
      res.set('Content-Disposition', `attachment; filename="stocktake-reconciliation-${row.id}.json"`);
      res.json(row);
    } catch (error) {
      sendFailure(res, error);
    }
  });

  app.post('/api/stocktake/reconcile/preview', (req, res) => {
    const username = requireUser(req, res);
    if (!username) return;
    upload.single('file')(req, res, async (uploadError) => {
      if (uploadError) {
        sendFailure(res, uploadError);
        return;
      }
      try {
        if (!req.file) throw stocktakeError(400, 'Choose an Excel workbook.');
        const name = String(req.file.originalname || '').toLowerCase();
        if (!name.endsWith('.xlsx')) throw stocktakeError(400, 'Choose an .xlsx workbook.');
        const checksum = workbookChecksum(req.file.buffer);
        const workbook = await parseStocktakeWorkbook(req.file.buffer);
        const { rows } = await query(PRODUCT_SQL);
        const plan = buildStocktakePlan(workbook, rows);
        const products = rows.map(normaliseProduct).filter((product) => inReconciliationScope(product.sku));
        const snapshots = {};
        const baseline = [];
        for (const product of products) {
          snapshots[product.id] = snapshotOf(product);
          baseline.push({
            id: product.id,
            sku: product.sku,
            category: product.category,
            name: product.name,
            quantity: product.quantity,
            retail: product.retail,
            code: product.code,
            notes: product.notes,
            cost: product.cost,
            fees: product.fees,
            postage: product.postage,
            postage_group: product.postage_group,
            on_ebay: product.on_ebay,
            ebay_status: product.ebay_status,
          });
        }
        const saved = await insertStocktakePreview(query, {
          username,
          filename: req.file.originalname,
          checksum,
          plan,
          snapshots,
          baseline,
        });
        const selected = selectChanges(plan, {});
        res.json({
          previewId: saved.id,
          expiresAt: saved.expires_at,
          plan: publicPlan(plan),
          baseline,
          totals: stockTotals(rows, selected),
          canConfirm: plan.errors.length === 0,
        });
      } catch (error) {
        sendFailure(res, error);
      }
    });
  });

  app.post('/api/stocktake/reconcile/confirm', async (req, res) => {
    const username = requireUser(req, res);
    if (!username) return;
    const body = req.body || {};
    try {
      const result = await withTransaction((client) => confirmStocktake(client, {
        previewId: body.previewId,
        username,
        included: body.included,
        acknowledgeLowCoverage: body.acknowledgeLowCoverage,
        massZeroConfirmation: body.massZeroConfirmation,
        backupId: body.backupId,
      }));
      res.json({
        ok: true,
        reconciliationId: result.reconciliationId,
        createdAt: result.createdAt,
        report: {
          applied: result.report.applied,
          appliedCount: result.report.appliedCount,
          excluded: result.report.excluded,
        },
        totals: result.totals,
        audit: result.audit,
      });
    } catch (error) {
      sendFailure(res, error);
    }
  });
}
