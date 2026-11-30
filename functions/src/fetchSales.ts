import { parse } from "csv-parse/sync";
import { RawSaleRow, SaleRecord } from "./types";

const BASE_URL =
  "https://web.assess.co.polk.ia.us/info/web/exports/res/sales/juris";

export interface CsvFetchResult {
  text: string;
  /** The export file's Last-Modified header, when the server sends one. */
  lastModified: Date | null;
}

/**
 * The county took an export down rather than letting it fail. In Nov 2026 the
 * assessor moved to a new vendor site and every old export URL began
 * redirecting to the county's assessor page, which `fetch` would otherwise
 * follow to a 200 and hand our CSV parser a web page.
 */
export class SourceRetiredError extends Error {
  constructor(
    readonly url: string,
    /** Where the county now sends the request, when it says. */
    readonly location: string | null
  ) {
    super(
      location
        ? `County export retired: ${url} now redirects to ${location}`
        : `County export retired: ${url} now serves a web page, not a CSV`
    );
    this.name = "SourceRetiredError";
  }
}

/**
 * Fetch one county export. Redirects are never followed: the exports are
 * static files, so a redirect means the file is gone, not moved.
 */
export async function fetchExport(url: string): Promise<CsvFetchResult> {
  const response = await fetch(url, { redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    throw new SourceRetiredError(url, response.headers.get("location"));
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch export: ${response.status} from ${url}`);
  }

  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (/text\/html/i.test(contentType) || /^\s*<(!doctype|html)/i.test(text)) {
    throw new SourceRetiredError(url, null);
  }

  const header = response.headers.get("last-modified");
  const lastModified = header ? new Date(header) : null;

  return {
    text,
    lastModified:
      lastModified && !isNaN(lastModified.getTime()) ? lastModified : null,
  };
}

/**
 * Fetch CSV data from Polk County Assessor for a given jurisdiction and year.
 */
export function fetchCsv(
  jurisdictionCode: string,
  year: number
): Promise<CsvFetchResult> {
  return fetchExport(`${BASE_URL}/${jurisdictionCode}/${year}.csv`);
}

/**
 * Parse CSV text into raw sale row objects.
 */
export function parseCsv(csvText: string): RawSaleRow[] {
  const records = parse(csvText, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
  }) as Record<string, string>[];

  return records.map((row) => ({
    sale_date: row["sale_date"] ?? "",
    price: row["price"] ?? "",
    address: row["address"] ?? "",
    zip: row["zip"] ?? "",
    buyer: row["buyer"] ?? "",
    seller: row["seller"] ?? "",
    quality1: row["quality1"] ?? "",
    book: row["book"] ?? "",
    pg: row["pg"] ?? "",
    occupancy: row["occupancy"] ?? "",
    residence_type: row["residence_type"] ?? "",
    total_living_area: row["total_living_area"] ?? "",
    year_built: row["year_built"] ?? "",
  }));
}

/**
 * Filter rows to arm's-length sales within the given date range.
 */
export function filterByDateAndQuality(
  rows: RawSaleRow[],
  cutoffDate: Date
): RawSaleRow[] {
  return rows.filter((row) => {
    if (row.quality1 !== "Arms Length") return false;

    const saleDate = parseSaleDate(row.sale_date);
    if (!saleDate) return false;

    return saleDate >= cutoffDate;
  });
}

/**
 * Convert raw rows to SaleRecord objects.
 */
export function toSaleRecords(
  rows: RawSaleRow[],
  fetchYear: number
): SaleRecord[] {
  const results: SaleRecord[] = [];
  for (const row of rows) {
    const saleDate = parseSaleDate(row.sale_date);
    if (!saleDate) continue;

    results.push({
      address: row.address,
      city: "ANKENY",
      zip: row.zip,
      buyer: row.buyer,
      seller: row.seller,
      saleDate,
      price: parseInt(row.price, 10) || 0,
      lat: null,
      lon: null,
      distanceMiles: null,
      residenceType: row.occupancy || row.residence_type,
      totalLivingArea: parseInt(row.total_living_area, 10) || null,
      yearBuilt: parseInt(row.year_built, 10) || null,
      quality1: row.quality1,
      geocodeStatus: "no_match",
      fetchYear,
      sourceKey: `${row.book}-${row.pg}`,
      source: "sales",
    });
  }
  return results;
}

/**
 * Remove records whose sourceKey already exists in the provided set.
 */
export function dedup(
  records: SaleRecord[],
  existingKeys: Set<string>
): SaleRecord[] {
  return records.filter((r) => !existingKeys.has(r.sourceKey));
}

/**
 * Get the years we need to fetch CSVs for, based on the timeframe.
 */
export function getYearsToFetch(timeframeMonths: number): number[] {
  const now = new Date();
  const currentYear = now.getFullYear();
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - timeframeMonths);
  const cutoffYear = cutoff.getFullYear();

  const years = [currentYear];
  if (cutoffYear < currentYear) {
    years.push(cutoffYear);
  }
  return years;
}

/**
 * The most recent sale date present in the raw rows, ignoring quality and
 * date filters. This is how fresh the county's export actually is, which is
 * not the same as when the file was last rewritten.
 */
export function maxSaleDate(rows: RawSaleRow[]): Date | null {
  let max: Date | null = null;
  for (const row of rows) {
    const d = parseSaleDate(row.sale_date);
    if (d && (!max || d > max)) max = d;
  }
  return max;
}

/**
 * Parse date strings like "03/15/2026" or "2026-03-15".
 */
export function parseSaleDate(dateStr: string): Date | null {
  if (!dateStr) return null;

  // Try MM/DD/YYYY
  const slashMatch = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slashMatch) {
    return new Date(
      parseInt(slashMatch[3]),
      parseInt(slashMatch[1]) - 1,
      parseInt(slashMatch[2])
    );
  }

  // Try YYYY-MM-DD
  const dashMatch = dateStr.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (dashMatch) {
    return new Date(
      parseInt(dashMatch[1]),
      parseInt(dashMatch[2]) - 1,
      parseInt(dashMatch[3])
    );
  }

  return null;
}
