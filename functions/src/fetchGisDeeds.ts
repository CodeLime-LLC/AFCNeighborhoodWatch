import { SourceRetiredError } from "./fetchSales";
import { looksLikeEntity } from "./fetchTransfers";
import { haversineDistanceMiles } from "./geocode";
import { SaleRecord } from "./types";

/**
 * Polk County Auditor's public parcel service. In Nov 2026 the assessor's new
 * vendor site took down the CSV exports this pipeline was built on; the
 * Auditor's GIS kept publishing every recorded deed, usually within days.
 *
 * It carries no sale price, no arm's-length grading and only a coarse tax
 * class (Residential / Commercial / ...), so residential class, a person (not
 * an organisation) on the deed, and a mailing address matching the property
 * stand in for the old exports' filters.
 */
const GIS_BASE =
  "https://gis4.polkcountyiowa.gov/server/rest/services/Public/Polk_County_Parcels";
const MAP = `${GIS_BASE}/MapServer`;
const FEATURE = `${GIS_BASE}/FeatureServer`;
const LAYER = {
  /** Feature layer of parcel polygons; queried for centroids. */
  polygons: `${FEATURE}/1`,
  parcel: `${MAP}/2`,
  situs: `${MAP}/3`,
  value: `${MAP}/4`,
  owners: `${MAP}/5`,
};

/** The app's radius slider tops out at 5 miles; the report filters from there. */
export const INGEST_RADIUS_MILES = 5;

/**
 * Tax classes a household lives in. "Residential (MR R3+)" is apartment
 * buildings and "Exempt Residential" is non-profit housing — not movers.
 */
export const RESIDENTIAL_CLASSES = new Set(["Residential", "Ag Dwelling"]);

const PAGE_SIZE = 1000;
const IN_CHUNK = 150;

type Attributes = Record<string, unknown>;

interface QueryResponse {
  features?: { attributes: Attributes; centroid?: { x: number; y: number } }[];
  exceededTransferLimit?: boolean;
  error?: { code?: number; message?: string };
}

/**
 * One ArcGIS REST query. A redirect or an HTML page means the service has
 * gone the way of the old exports, and is reported as retired, not as a
 * transient failure.
 */
export async function arcgisQuery(
  layerUrl: string,
  params: Record<string, string>
): Promise<QueryResponse> {
  const url = `${layerUrl}/query`;
  const body = new URLSearchParams({ f: "json", returnGeometry: "false", ...params });
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { method: "POST", body, redirect: "manual" });
      if (response.status >= 300 && response.status < 400) {
        throw new SourceRetiredError(url, response.headers.get("location"));
      }
      if (!response.ok) {
        throw new Error(`County GIS query failed: ${response.status} from ${url}`);
      }
      const text = await response.text();
      if (/^\s*</.test(text)) throw new SourceRetiredError(url, null);
      const json = JSON.parse(text) as QueryResponse;
      if (json.error) {
        throw new Error(
          `County GIS error ${json.error.code ?? ""}: ${json.error.message ?? "unknown"} from ${url}`
        );
      }
      return json;
    } catch (error) {
      if (error instanceof SourceRetiredError) throw error;
      lastError = error;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function queryAll(
  layerUrl: string,
  params: Record<string, string>
): Promise<NonNullable<QueryResponse["features"]>> {
  const out: NonNullable<QueryResponse["features"]> = [];
  for (let offset = 0; ; ) {
    const page = await arcgisQuery(layerUrl, {
      ...params,
      orderByFields: "OBJECTID",
      resultOffset: String(offset),
      resultRecordCount: String(PAGE_SIZE),
    });
    const features = page.features ?? [];
    out.push(...features);
    offset += features.length;
    if (features.length === 0 || (!page.exceededTransferLimit && features.length < PAGE_SIZE)) {
      return out;
    }
  }
}

async function queryByParcel(
  layerUrl: string,
  field: string,
  parcels: string[],
  params: Record<string, string>
) {
  const out: NonNullable<QueryResponse["features"]> = [];
  for (let i = 0; i < parcels.length; i += IN_CHUNK) {
    const list = parcels
      .slice(i, i + IN_CHUNK)
      .map((p) => `'${p.replace(/'/g, "''")}'`)
      .join(",");
    const page = await arcgisQuery(layerUrl, { ...params, where: `${field} IN (${list})` });
    out.push(...(page.features ?? []));
  }
  return out;
}

export interface GisDeed {
  parcel: string;
  /** Epoch ms, as the county records it (a recording instant, not midnight). */
  deededAt: number;
  book: string | null;
  page: string | null;
}

export interface GisSitus {
  parcel: string;
  line: string;
  city: string;
  zip: string;
}

export interface GisOwner {
  parcel: string;
  type: string;
  name: string;
  line1: string | null;
}

export interface GisSnapshot {
  deeds: GisDeed[];
  centroids: Map<string, { lat: number; lon: number }>;
  situs: Map<string, GisSitus>;
  classes: Map<string, string>;
  owners: GisOwner[];
}

const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v)).trim();

/** Street line as the county writes it: "1409 SE DELAWARE AVE APT 4". */
export function situsLine(a: Attributes): string {
  return ["StreetNumber", "HouseFraction", "PreDirection", "StreetName", "StreetType",
    "PostDirection", "UnitType", "Unit"]
    .map((k) => str(a[k]))
    .filter(Boolean)
    .join(" ");
}

/** Comparison form: "BEL-AIRE" and "BEL AIRE", "TIMBER GREEN" and "TIMBERGREEN" agree. */
export function normalizeAddress(line: string): string {
  return line.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Pull every deed recorded since `since`, then everything needed to judge the
 * ones within the ingest radius of the church.
 */
export async function fetchGisSnapshot(
  since: Date,
  church: { lat: number; lon: number },
  radiusMiles = INGEST_RADIUS_MILES
): Promise<GisSnapshot & { newestDeed: Date | null }> {
  const day = since.toISOString().slice(0, 10);
  const deedFeatures = await queryAll(LAYER.parcel, {
    where: `LastDeededDate >= DATE '${day}'`,
    outFields: "ParcelNumber,LastDeededDate,LastDeededBook,LastDeededPage",
  });
  const deeds: GisDeed[] = deedFeatures
    .map(({ attributes: a }) => ({
      parcel: str(a.ParcelNumber),
      deededAt: Number(a.LastDeededDate),
      book: str(a.LastDeededBook) || null,
      page: str(a.LastDeededPage) || null,
    }))
    .filter((d) => d.parcel && Number.isFinite(d.deededAt));

  // The county's newest deed, whatever survives our filters — the freshness
  // signal. Dates past today are data-entry typos (one reads 2049).
  const now = Date.now();
  const newest = deeds.reduce<number | null>(
    (best, d) => (d.deededAt <= now && (best === null || d.deededAt > best) ? d.deededAt : best),
    null
  );

  const centroids = new Map<string, { lat: number; lon: number }>();
  const polys = await queryByParcel(
    LAYER.polygons,
    "Parcel_Number",
    [...new Set(deeds.map((d) => d.parcel))],
    { outFields: "Parcel_Number", returnCentroid: "true", outSR: "4326" }
  );
  for (const f of polys) {
    if (!f.centroid) continue;
    const point = { lat: f.centroid.y, lon: f.centroid.x };
    if (haversineDistanceMiles(church.lat, church.lon, point.lat, point.lon) <= radiusMiles) {
      centroids.set(str(f.attributes.Parcel_Number), point);
    }
  }

  const near = [...centroids.keys()];
  const situs = new Map<string, GisSitus>();
  for (const { attributes: a } of await queryByParcel(LAYER.situs, "ParcelNumber", near, {
    outFields: "*",
  })) {
    const parcel = str(a.ParcelNumber);
    if (situs.has(parcel) && !a.IsPrimary) continue;
    situs.set(parcel, {
      parcel,
      line: situsLine(a),
      city: str(a.CityName),
      zip: str(a.PostalCode),
    });
  }

  const classes = new Map<string, string>();
  for (const { attributes: a } of await queryByParcel(LAYER.value, "ParcelNumber", near, {
    outFields: "ParcelNumber,ClassDescription",
  })) {
    classes.set(str(a.ParcelNumber), str(a.ClassDescription));
  }

  const owners: GisOwner[] = (
    await queryByParcel(LAYER.owners, "ParcelNumber", near, {
      outFields: "ParcelNumber,OwnerType,Name,Line1",
    })
  ).map(({ attributes: a }) => ({
    parcel: str(a.ParcelNumber),
    type: str(a.OwnerType),
    name: str(a.Name),
    line1: str(a.Line1) || null,
  }));

  return {
    deeds,
    centroids,
    situs,
    classes,
    owners,
    newestDeed: newest === null ? null : new Date(newest),
  };
}

/**
 * The county stamps deeds with a recording instant. Sale dates in this app are
 * midnight UTC standing for a calendar day, so take the day in Central.
 */
export function centralDay(epochMs: number): Date {
  const [y, m, d] = new Date(epochMs)
    .toLocaleDateString("en-CA", { timeZone: "America/Chicago" })
    .split("-")
    .map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export interface GisFilterCounts {
  deeds: number;
  inRadius: number;
  residential: number;
  household: number;
  ownerOccupied: number;
}

/**
 * Judge each in-radius deed. Pure, so the filters are pinned by tests.
 */
export function buildGisRecords(
  snap: GisSnapshot,
  church: { lat: number; lon: number },
  fetchYear: number
): { records: SaleRecord[]; counts: GisFilterCounts } {
  const ownersByParcel = new Map<string, GisOwner[]>();
  for (const o of snap.owners) {
    const list = ownersByParcel.get(o.parcel) ?? [];
    list.push(o);
    ownersByParcel.set(o.parcel, list);
  }

  const counts: GisFilterCounts = {
    deeds: snap.deeds.length,
    inRadius: 0,
    residential: 0,
    household: 0,
    ownerOccupied: 0,
  };
  const records: SaleRecord[] = [];

  for (const deed of snap.deeds) {
    const point = snap.centroids.get(deed.parcel);
    const situs = snap.situs.get(deed.parcel);
    if (!point || !situs || !situs.line) continue;
    counts.inRadius++;

    const cls = snap.classes.get(deed.parcel) ?? "";
    if (!RESIDENTIAL_CLASSES.has(cls)) continue;
    counts.residential++;

    const owners = ownersByParcel.get(deed.parcel) ?? [];
    const onDeed = owners.filter((o) => o.type === "Deed" && o.name).map((o) => o.name);
    // A trust, trustee or company on title is re-titling or investment, not a
    // household moving in. Trustee rows only ever accompany a trust.
    if (
      onDeed.length === 0 ||
      onDeed.some(looksLikeEntity) ||
      owners.some((o) => o.type === "Trustee")
    ) {
      continue;
    }
    counts.household++;

    // Mail sent to the property is our only sign the owner lives there; an
    // out-of-town or builder's mailing address is a landlord or a spec home.
    const home = normalizeAddress(situs.line);
    const livesThere = owners.some(
      (o) => o.type === "Mail To" && o.line1 && normalizeAddress(o.line1) === home
    );
    if (!livesThere) continue;
    counts.ownerOccupied++;

    records.push({
      address: situs.line,
      city: situs.city,
      zip: situs.zip,
      buyer: onDeed.join(" & "),
      seller: "",
      saleDate: centralDay(deed.deededAt),
      price: 0,
      lat: point.lat,
      lon: point.lon,
      distanceMiles: haversineDistanceMiles(church.lat, church.lon, point.lat, point.lon),
      residenceType: cls,
      totalLivingArea: null,
      yearBuilt: null,
      quality1: "Recorded deed",
      geocodeStatus: "matched",
      fetchYear,
      // Same book-page key as the old exports, so a deed they already
      // delivered is recognised and never reported twice.
      sourceKey:
        deed.book && deed.page
          ? `${deed.book}-${deed.page}`
          : `parcel-${deed.parcel}-${deed.deededAt}`,
      source: "gis",
    });
  }
  return { records, counts };
}
