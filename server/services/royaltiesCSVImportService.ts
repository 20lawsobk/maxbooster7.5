/**
 * Imports royalty statements from other distributors.
 *
 * The rows are the user's own record of money paid elsewhere. They live in
 * royalty_import_rows, away from revenue_events and the payout ledger, so an
 * uploaded file can inform reports but can never become a payable balance.
 */
import crypto from "node:crypto";
import { parse } from "csv-parse/sync";
import { inTransaction, sqlPool, type SqlClient } from "../lib/sqlTransaction.js";
import { logger } from "../logger.js";
import type { CSVImportJobData, CSVImportResult } from "./queueService.js";

export const REQUIRED_FIELDS = ["source", "amount", "occurredAt"] as const;
const OPTIONAL_FIELDS = ["currency", "title", "isrc", "territory", "units"] as const;
const FIELDS = [...REQUIRED_FIELDS, ...OPTIONAL_FIELDS] as const;
type Field = (typeof FIELDS)[number];
export type ColumnMapping = Partial<Record<Field, string>>;

/** Headers used by common statements, compared without case or punctuation. */
const ALIASES: Record<Field, string[]> = {
  source: ["source", "store", "platform", "dsp", "retailer", "service", "store name"],
  amount: ["amount", "earnings", "revenue", "net revenue", "earnings (usd)", "royalty", "net amount", "your earnings"],
  occurredAt: ["occurredat", "sale month", "sales period", "period", "date", "sale date", "reporting date", "month"],
  currency: ["currency", "currency code"],
  title: ["title", "track title", "song title", "track", "release title"],
  isrc: ["isrc"],
  territory: ["territory", "country", "country of sale", "region"],
  units: ["units", "quantity", "streams", "count"],
};
const MAX_ROWS = 100_000;
const MAX_REPORTED_ERRORS = 100;
const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/** A problem with the file the user can fix. */
export class RoyaltyImportError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface ImportRow {
  source: string; amount: string; currency: string; occurredAt: string;
  title: string | null; isrc: string | null; territory: string | null; units: number | null;
}

/** "1,234.56", "$12.30" and "(4.50)" are accepted; "1.234,56" is refused as ambiguous. */
export function parseAmount(raw: string): string | null {
  const text = raw.trim();
  const negative = /^\(.*\)$/.test(text) || /^-/.test(text);
  const digits = text.replace(/^[(-]\s*|\)$/g, "").replace(/^[$€£]\s*/, "");
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(digits)) return null;
  const [whole, fraction = ""] = digits.replace(/,/g, "").split(".");
  if (whole.length > 11) return null;
  return `${negative ? "-" : ""}${whole}.${fraction.slice(0, 6).padEnd(6, "0")}`;
}

/** Only unambiguous dates: 2026-01-31, 2026-01, 2026/01/31, "Jan 2026", "January 2026". */
export function parsePeriod(raw: string): string | null {
  const text = raw.trim();
  let match = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?(?:[T ].*)?$/.exec(text);
  let parts: [number, number, number] | null = match
    ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 1)] : null;
  if (!parts && (match = /^([A-Za-z]{3,9})\.?[ -](\d{4})$/.exec(text))) {
    const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
      .indexOf(match[1].slice(0, 3).toLowerCase()) + 1;
    if (month) parts = [Number(match[2]), month, 1];
  }
  if (!parts) return null;
  const date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  const exact = date.getUTCFullYear() === parts[0] && date.getUTCMonth() === parts[1] - 1 && date.getUTCDate() === parts[2];
  return exact && parts[0] >= 1990 && date.getTime() <= Date.now() + 86_400_000
    ? date.toISOString().slice(0, 10) : null;
}

export function suggestMapping(headers: readonly string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  for (const field of FIELDS)
    for (const alias of ALIASES[field]) {
      const header = headers.find((name) => normalize(name) === normalize(alias));
      if (header !== undefined) { mapping[field] = header; break; }
    }
  return mapping;
}

export class RoyaltiesCSVImportService {
  constructor(
    private readonly database: SqlClient = sqlPool,
    private readonly transaction: typeof inTransaction = inTransaction,
  ) {}

  parseCSV(buffer: Buffer): { headers: string[]; rows: Array<Record<string, string>> } {
    let rows: Array<Record<string, string>>;
    try {
      rows = parse(buffer, { columns: true, skip_empty_lines: true, trim: true, bom: true, to: MAX_ROWS + 1 });
    } catch (error) {
      throw new RoyaltyImportError(`This file is not a readable CSV: ${(error as Error).message}`);
    }
    if (!rows.length) throw new RoyaltyImportError("The file has no rows");
    if (rows.length > MAX_ROWS) throw new RoyaltyImportError(`A file can have at most ${MAX_ROWS} rows`);
    return { headers: Object.keys(rows[0]), rows };
  }

  resolveMapping(headers: string[], requested: ColumnMapping = {}): ColumnMapping {
    const mapping = { ...suggestMapping(headers), ...requested };
    for (const [field, header] of Object.entries(mapping))
      if (!headers.includes(header!)) throw new RoyaltyImportError(`Column "${header}" for ${field} is not in the file`);
    const missing = REQUIRED_FIELDS.filter((field) => !mapping[field]);
    if (missing.length) throw new RoyaltyImportError(`Choose the column for: ${missing.join(", ")}`);
    return mapping;
  }

  readRow(raw: Record<string, string>, mapping: ColumnMapping): { row?: ImportRow; errors: string[] } {
    const value = (field: Field) => (mapping[field] ? (raw[mapping[field]!] ?? "").trim() : "");
    const errors: string[] = [];
    const source = value("source"), amount = parseAmount(value("amount")), occurredAt = parsePeriod(value("occurredAt"));
    const currency = (value("currency") || "USD").toUpperCase();
    const isrc = value("isrc").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!source) errors.push("Missing store or source");
    if (amount === null) errors.push(`Amount "${value("amount")}" is not a clear number`);
    if (occurredAt === null) errors.push(`Date "${value("occurredAt")}" is not a clear past date`);
    if (!/^[A-Z]{3}$/.test(currency)) errors.push(`Currency "${currency}" is not a 3-letter code`);
    if (isrc && !/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc)) errors.push(`ISRC "${value("isrc")}" is not valid`);
    const unitsText = value("units").replace(/,/g, "");
    if (unitsText && !/^-?\d{1,15}(?:\.0+)?$/.test(unitsText)) errors.push(`Units "${value("units")}" is not a whole number`);
    if (errors.length) return { errors };
    return { errors, row: {
      source: source.slice(0, 200), amount: amount!, currency, occurredAt: occurredAt!,
      title: value("title").slice(0, 500) || null, isrc: isrc || null,
      territory: value("territory").slice(0, 100) || null, units: unitsText ? Math.trunc(Number(unitsText)) : null,
    } };
  }

  private hash = (buffer: Buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

  async preview(buffer: Buffer, userId: string, requested?: ColumnMapping) {
    const { headers, rows } = this.parseCSV(buffer);
    const mapping = this.resolveMapping(headers, requested);
    const checked = rows.map((raw, index) => {
      const { row, errors } = this.readRow(raw, mapping);
      return { line: index + 2, errors, values: row ?? null }; // line 1 is the header
    });
    const rejected = checked.filter((item) => item.errors.length);
    const existing = await this.database.query(
      "SELECT id FROM royalty_imports WHERE user_id = $1 AND file_hash = $2 AND status <> 'failed'", [userId, this.hash(buffer)]);
    return {
      headers, mapping, totalRows: rows.length, validRows: rows.length - rejected.length,
      rejectedRows: rejected.length, alreadyImported: existing.rows.length > 0,
      sample: checked.slice(0, 20),
      errors: rejected.slice(0, MAX_REPORTED_ERRORS).map(({ line, errors }) => ({ line, errors })),
    };
  }

  /** Saves the file and queues it. The same file is only ever counted once. */
  async start(buffer: Buffer, filename: string, userId: string, requested?: ColumnMapping): Promise<{ importId: string }> {
    const { headers, rows } = this.parseCSV(buffer);
    const mapping = this.resolveMapping(headers, requested);
    const { rows: created } = await this.database.query(
      `INSERT INTO royalty_imports (user_id, filename, file_hash, mapping, rows_total)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, file_hash) DO UPDATE SET status = 'queued', mapping = EXCLUDED.mapping,
         errors = '[]', created_at = now(), completed_at = NULL
         WHERE royalty_imports.status = 'failed' RETURNING id`,
      [userId, filename.slice(0, 255), this.hash(buffer), JSON.stringify(mapping), rows.length]);
    if (!created[0]) throw new RoyaltyImportError("You have already imported this file", 409);
    const importId: string = created[0].id;
    try {
      const [{ storageService }, { queueService }] = await Promise.all([
        import("./storageService.js"), import("./queueService.js")]);
      const storageKey = await storageService.uploadFile(buffer, "csv-imports", `${importId}.csv`, "text/csv");
      await this.database.query("UPDATE royalty_imports SET storage_key = $2 WHERE id = $1", [importId, storageKey]);
      await queueService.addCSVImportJob({ userId, storageKey, importId, type: "royalties" });
    } catch (error) {
      await this.fail(importId, "The file could not be queued. Try again.");
      throw error;
    }
    return { importId };
  }

  private async fail(importId: string, message: string): Promise<void> {
    await this.database.query(
      `UPDATE royalty_imports SET status = 'failed', errors = $2, completed_at = now() WHERE id = $1`,
      [importId, JSON.stringify([{ line: null, errors: [message] }])]);
  }

  /** Worker entry. Safe to repeat: a retry replaces the rows of the same import. */
  async processCSVImport(data: CSVImportJobData): Promise<CSVImportResult> {
    const started = Date.now();
    const { storageService } = await import("./storageService.js");
    const buffer = await storageService.downloadFile(data.storageKey);
    try {
      const { imported, rejected, total } = await this.store(data.importId, data.userId, buffer);
      await storageService.deleteFile(data.storageKey).catch((err: unknown) =>
        logger.warn({ err, importId: data.importId }, "Imported CSV could not be removed from storage"));
      return { rowsProcessed: total, errors: rejected, duration: Date.now() - started, imported };
    } catch (error) {
      await this.fail(data.importId, error instanceof RoyaltyImportError ? error.message : "The import stopped. Upload the file again.");
      throw error;
    }
  }

  async store(importId: string, userId: string, buffer: Buffer) {
    return this.transaction(async (client) => {
      const record = (await client.query(
        "SELECT * FROM royalty_imports WHERE id = $1 AND user_id = $2 FOR UPDATE", [importId, userId])).rows[0];
      if (!record) throw new RoyaltyImportError("Import not found", 404);
      if (record.file_hash !== this.hash(buffer)) throw new RoyaltyImportError("The stored file does not match this import");
      if (record.status === "completed")
        return { imported: record.rows_imported, rejected: record.rows_rejected, total: record.rows_total };
      const { rows } = this.parseCSV(buffer);
      const valid: Array<ImportRow & { rowNumber: number }> = [];
      const errors: Array<{ line: number; errors: string[] }> = [];
      let rejected = 0;
      rows.forEach((raw, index) => {
        const { row, errors: problems } = this.readRow(raw, record.mapping);
        if (row) valid.push({ ...row, rowNumber: index + 2 });
        else if (++rejected <= MAX_REPORTED_ERRORS) errors.push({ line: index + 2, errors: problems });
      });
      await client.query("DELETE FROM royalty_import_rows WHERE import_id = $1", [importId]);
      for (let at = 0; at < valid.length; at += 1000)
        await client.query(
          `INSERT INTO royalty_import_rows (import_id, row_number, user_id, source, amount, currency,
             occurred_at, title, isrc, territory, units)
           SELECT $1, "rowNumber", $2, source, amount, currency, "occurredAt", title, isrc, territory, units
           FROM jsonb_to_recordset($3::jsonb) AS r("rowNumber" int, source text, amount numeric, currency text,
             "occurredAt" timestamp, title text, isrc text, territory text, units bigint)`,
          [importId, userId, JSON.stringify(valid.slice(at, at + 1000))]);
      await client.query(
        `UPDATE royalty_imports SET status = 'completed', rows_total = $2, rows_imported = $3, rows_rejected = $4,
           errors = $5, storage_key = NULL, completed_at = now() WHERE id = $1`,
        [importId, rows.length, valid.length, rejected, JSON.stringify(errors)]);
      return { imported: valid.length, rejected, total: rows.length };
    });
  }

  async list(userId: string) {
    const { rows } = await this.database.query(
      `SELECT id, filename, status, rows_total AS "rowsTotal", rows_imported AS "rowsImported",
         rows_rejected AS "rowsRejected", errors, created_at AS "createdAt", completed_at AS "completedAt"
       FROM royalty_imports WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [userId]);
    return rows;
  }

  /** Totals per currency; amounts in different currencies are never added up. */
  async summary(userId: string) {
    const { rows } = await this.database.query(
      `SELECT source, currency, to_char(date_trunc('month', occurred_at), 'YYYY-MM') AS month,
         sum(amount)::text AS amount, COALESCE(sum(units), 0)::text AS units
       FROM royalty_import_rows WHERE user_id = $1 GROUP BY 1, 2, 3 ORDER BY 3 DESC, 1 LIMIT 5000`, [userId]);
    return rows.map((row) => ({ ...row, units: Number(row.units) }));
  }

  async remove(importId: string, userId: string): Promise<void> {
    const { rows } = await this.database.query(
      `DELETE FROM royalty_imports WHERE id = $1 AND user_id = $2 AND status IN ('completed', 'failed') RETURNING id`,
      [importId, userId]);
    if (!rows[0]) throw new RoyaltyImportError("Import not found, or still running", 404);
  }
}

export const royaltiesCSVImportService = new RoyaltiesCSVImportService();
