import ExcelJS from 'exceljs';
import { canonicalSku } from './retiredCategoryC.js';

export const STOCKTAKE_CATEGORIES = ['A', 'B', 'D', 'E', 'F', 'G', 'P', 'R', 'S'];

export const SHEET_COLUMNS = {
  A: { sku: 'A', name: 'B', quantity: 'C', ebay: 'D', notes: 'E', retail: 'G' },
  B: { sku: 'A', name: 'B', quantity: 'C', ebay: 'D', notes: 'F', retail: 'I' },
  D: { sku: 'A', name: 'B', quantity: 'C', ebay: 'D', notes: 'F', retail: 'I' },
  E: { sku: 'A', name: 'B', quantity: 'G', ebay: 'H', notes: 'J', retail: 'M' },
  F: { sku: 'A', name: 'B', quantity: 'C', ebay: 'D', notes: 'F', retail: 'I' },
  G: { sku: 'A', name: 'B', quantity: 'C', ebay: 'E', notes: 'F', retail: 'I' },
  P: { sku: 'A', name: 'B', quantity: 'C', ebay: 'D', notes: 'F', retail: 'I' },
  R: { sku: 'A', name: 'B', quantity: 'C', ebay: 'D', notes: 'F', retail: 'I' },
  S: { sku: 'A', name: 'B', quantity: 'C', ebay: 'D', notes: 'F', retail: 'I' },
};

const HEADING_ALIASES = {
  sku: ['sku', 'item'],
  name: ['product', 'item', 'name', 'description'],
  quantity: ['quantity', 'quant', 'quan', 'qty'],
  ebay: ['ebay', 'on ebay', 'onebay', 'listed'],
  notes: ['notes', 'comments', 'comment'],
  retail: ['retail', 'price'],
};

const PG_INTEGER_MAX = 2147483647;

export function columnIndex(letter) {
  let index = 0;
  for (const char of String(letter || '').toUpperCase()) {
    index = index * 26 + (char.charCodeAt(0) - 64);
  }
  return index;
}

export function normaliseHeading(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function headingMatches(role, value) {
  return HEADING_ALIASES[role].includes(normaliseHeading(value));
}

function cellText(cell) {
  if (!cell) return '';
  const value = cell.value;
  if (value == null) return '';
  if (typeof value === 'object' && Array.isArray(value.richText)) {
    return value.richText.map((part) => part.text || '').join('');
  }
  if (typeof value === 'object' && typeof value.text === 'string' && value.formula == null && value.result == null) {
    return value.text;
  }
  return cell.text == null ? String(value) : String(cell.text);
}

function readCell(cell) {
  if (!cell || cell.value == null || cell.value === '') {
    return { blank: true, value: null, error: null };
  }
  const value = cell.value;
  if (typeof value === 'object') {
    if (value.error) return { blank: false, value: null, error: String(value.error) };
    if (Array.isArray(value.richText)) {
      const text = value.richText.map((part) => part.text || '').join('').trim();
      return text === ''
        ? { blank: true, value: null, error: null }
        : { blank: false, value: text, error: null };
    }
    if (Object.prototype.hasOwnProperty.call(value, 'result')) {
      if (value.result && typeof value.result === 'object' && value.result.error) {
        return { blank: false, value: null, error: String(value.result.error) };
      }
      if (value.result == null || value.result === '') {
        return { blank: true, value: null, error: null };
      }
      return { blank: false, value: value.result, error: null };
    }
    if (value instanceof Date) {
      return { blank: false, value: null, error: 'Unexpected date' };
    }
  }
  if (typeof value === 'string' && value.trim() === '') {
    return { blank: true, value: null, error: null };
  }
  return { blank: false, value, error: null };
}

function formulaError(raw) {
  const text = String(raw ?? '').trim();
  return text.startsWith('#') ? text : null;
}

function parseQuantity(cell) {
  if (cell.blank) return { blank: true, value: null, error: null };
  if (cell.error) return { blank: false, value: null, error: cell.error };
  const raw = typeof cell.value === 'string' ? cell.value.trim() : cell.value;
  const broken = formulaError(raw);
  if (broken) return { blank: false, value: null, error: broken };
  const number = typeof raw === 'number' ? raw : Number(String(raw).replace(/,/g, ''));
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0 || number > PG_INTEGER_MAX) {
    return { blank: false, value: null, error: 'Quantity must be a whole number of zero or more' };
  }
  return { blank: false, value: number, error: null };
}

function parseRetail(cell) {
  if (cell.blank) return { blank: true, value: null, error: null };
  if (cell.error) return { blank: false, value: null, error: cell.error };
  const raw = typeof cell.value === 'string' ? cell.value.trim().replace(/[£,]/g, '') : cell.value;
  if (typeof raw === 'string' && raw.trim() === '') return { blank: true, value: null, error: null };
  const broken = formulaError(raw);
  if (broken) return { blank: false, value: null, error: broken };
  const number = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(number) || number < 0) {
    return { blank: false, value: null, error: 'Retail must be a number of zero or more' };
  }
  return { blank: false, value: Math.round(number * 100) / 100, error: null };
}

function parseEbay(cell) {
  if (cell.blank) return { value: 'not_listed', raw: '', error: null };
  if (cell.error) return { value: 'invalid', raw: cell.error, error: cell.error };
  const raw = String(cell.value).trim();
  if (raw === '') return { value: 'not_listed', raw: '', error: null };
  if (/^(y|yes)$/i.test(raw)) return { value: 'listed', raw, error: null };
  if (/^(a|auction)$/i.test(raw)) return { value: 'auction', raw, error: null };
  return { value: 'invalid', raw, error: `Unrecognised eBay value "${raw}"` };
}

function parseSku(cell) {
  if (cell.blank || cell.error) return '';
  if (typeof cell.value === 'number' && Number.isFinite(cell.value)) {
    return canonicalSku(String(cell.value));
  }
  return canonicalSku(String(cell.value));
}

function parseName(cell) {
  if (cell.blank || cell.error) return '';
  return String(cell.value).replace(/\u00a0/g, ' ').trim();
}

function parseNotes(cell) {
  if (cell.blank || cell.error) return '';
  return String(cell.value).replace(/\u00a0/g, ' ').trim();
}

function sheetByName(workbook, name) {
  return workbook.worksheets.find((sheet) => sheet.name.trim().toUpperCase() === name) || null;
}

export async function parseStocktakeWorkbook(buffer) {
  const errors = [];
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    return { ok: false, errors: [{ sheet: null, row: null, column: null, message: 'The file is not a readable Excel workbook.' }], rows: [] };
  }

  const rows = [];
  for (const category of STOCKTAKE_CATEGORIES) {
    const sheet = sheetByName(workbook, category);
    if (!sheet) {
      errors.push({ sheet: category, row: null, column: null, message: `Worksheet ${category} is missing.` });
      continue;
    }
    const columns = SHEET_COLUMNS[category];
    let headingsOk = true;
    for (const [role, letter] of Object.entries(columns)) {
      const cell = sheet.getRow(1).getCell(columnIndex(letter));
      const heading = cellText(cell);
      if (!headingMatches(role, heading)) {
        headingsOk = false;
        errors.push({
          sheet: category,
          row: 1,
          column: letter,
          message: `Column ${letter} on sheet ${category} is "${heading.trim() || '(blank)'}", which is not a ${role} heading.`,
        });
      }
    }
    if (!headingsOk) continue;

    const lastRow = sheet.actualRowCount || sheet.rowCount;
    for (let rowNumber = 2; rowNumber <= lastRow; rowNumber += 1) {
      const excelRow = sheet.getRow(rowNumber);
      const cells = Object.fromEntries(
        Object.entries(columns).map(([role, letter]) => [role, readCell(excelRow.getCell(columnIndex(letter)))])
      );
      const mappedBlank = Object.values(cells).every((cell) => cell.blank);
      if (mappedBlank) continue;

      const sku = parseSku(cells.sku);
      const name = parseName(cells.name);
      const quantity = parseQuantity(cells.quantity);
      const retail = parseRetail(cells.retail);
      const ebay = parseEbay(cells.ebay);
      const notes = parseNotes(cells.notes);

      if (!sku) {
        errors.push({
          sheet: category,
          row: rowNumber,
          column: columns.sku,
          message: `Row ${rowNumber} on sheet ${category} has values but no SKU.`,
        });
        continue;
      }
      if (sku.charAt(0) === 'C') {
        errors.push({
          sheet: category,
          row: rowNumber,
          column: columns.sku,
          message: `${sku} is a Category C SKU. Category C is excluded from this stocktake.`,
        });
        continue;
      }
      if (sku.charAt(0) !== category) {
        errors.push({
          sheet: category,
          row: rowNumber,
          column: columns.sku,
          message: `${sku} does not belong on sheet ${category}.`,
        });
        continue;
      }
      if (quantity.error) {
        errors.push({ sheet: category, row: rowNumber, column: columns.quantity, message: `${sku}: ${quantity.error}` });
      }
      if (retail.error) {
        errors.push({ sheet: category, row: rowNumber, column: columns.retail, message: `${sku}: ${retail.error}` });
      }
      if (ebay.error) {
        errors.push({ sheet: category, row: rowNumber, column: columns.ebay, message: `${sku}: ${ebay.error}` });
      }
      if (cells.notes.error) {
        errors.push({ sheet: category, row: rowNumber, column: columns.notes, message: `${sku}: notes contain ${cells.notes.error}` });
      }
      if (cells.name.error) {
        errors.push({ sheet: category, row: rowNumber, column: columns.name, message: `${sku}: name contains ${cells.name.error}` });
      }

      rows.push({
        sheet: category,
        row: rowNumber,
        sku,
        name,
        nameBlank: name === '',
        quantity: quantity.error ? null : quantity.value,
        quantityBlank: quantity.blank,
        notes,
        retail: retail.error ? null : retail.value,
        retailBlank: retail.blank,
        ebay: ebay.error ? 'invalid' : ebay.value,
        ebayRaw: ebay.raw,
        rowErrors: Boolean(quantity.error || retail.error || ebay.error || cells.notes.error || cells.name.error),
      });
    }
  }

  const seen = new Map();
  for (const row of rows) {
    if (seen.has(row.sku)) {
      const first = seen.get(row.sku);
      errors.push({
        sheet: row.sheet,
        row: row.row,
        column: SHEET_COLUMNS[row.sheet].sku,
        message: `${row.sku} is duplicated on sheet ${first.sheet} row ${first.row} and sheet ${row.sheet} row ${row.row}.`,
      });
    } else {
      seen.set(row.sku, row);
    }
  }

  return { ok: errors.length === 0, errors, rows };
}
