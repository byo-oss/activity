/**
 * RFC 4180 CSV for the audit export: CRLF line ends, and
 * spreadsheet formula neutralisation, so a value an attacker wrote (a user
 * agent, an id) can't run as a formula when the file is opened.
 */

/** A cell starting with one of these is prefixed with `'`. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * A cell holding one of these is quoted. `;` too: spreadsheets in locales
 * that separate cells with `;` would otherwise split the cell there, and a
 * piece starting with `=` would run as a formula.
 */
const NEEDS_QUOTES = /[",;\r\n]/;

/** One cell: `null` is empty; formula starts are neutralised, then quoted if needed. */
export function csvCell(value: string | null | undefined): string {
  if (value === null || value === undefined) return "";
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** One record, ending in CRLF. */
export function csvRow(values: readonly (string | null | undefined)[]): string {
  return `${values.map(csvCell).join(",")}\r\n`;
}
