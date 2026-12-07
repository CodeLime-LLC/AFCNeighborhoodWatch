"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RESIDENTIAL_CLASSES = exports.INGEST_RADIUS_MILES = void 0;
exports.arcgisQuery = arcgisQuery;
exports.situsLine = situsLine;
exports.normalizeAddress = normalizeAddress;
exports.fetchGisSnapshot = fetchGisSnapshot;
exports.centralDay = centralDay;
exports.buildGisRecords = buildGisRecords;
const fetchSales_1 = require("./fetchSales");
const fetchTransfers_1 = require("./fetchTransfers");
const geocode_1 = require("./geocode");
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
const GIS_BASE = "https://gis4.polkcountyiowa.gov/server/rest/services/Public/Polk_County_Parcels";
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
exports.INGEST_RADIUS_MILES = 5;
/**
 * Tax classes a household lives in. "Residential (MR R3+)" is apartment
 * buildings and "Exempt Residential" is non-profit housing — not movers.
 */
exports.RESIDENTIAL_CLASSES = new Set(["Residential", "Ag Dwelling"]);
const PAGE_SIZE = 1000;
const IN_CHUNK = 150;
/**
 * One ArcGIS REST query. A redirect or an HTML page means the service has
 * gone the way of the old exports, and is reported as retired, not as a
 * transient failure.
 */
async function arcgisQuery(layerUrl, params) {
    const url = `${layerUrl}/query`;
    const body = new URLSearchParams({ f: "json", returnGeometry: "false", ...params });
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const response = await fetch(url, { method: "POST", body, redirect: "manual" });
            if (response.status >= 300 && response.status < 400) {
                throw new fetchSales_1.SourceRetiredError(url, response.headers.get("location"));
            }
            if (!response.ok) {
                throw new Error(`County GIS query failed: ${response.status} from ${url}`);
            }
            const text = await response.text();
            if (/^\s*</.test(text))
                throw new fetchSales_1.SourceRetiredError(url, null);
            const json = JSON.parse(text);
            if (json.error) {
                throw new Error(`County GIS error ${json.error.code ?? ""}: ${json.error.message ?? "unknown"} from ${url}`);
            }
            return json;
        }
        catch (error) {
            if (error instanceof fetchSales_1.SourceRetiredError)
                throw error;
            lastError = error;
            await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
    }
    throw lastError;
}
async function queryAll(layerUrl, params) {
    const out = [];
    for (let offset = 0;;) {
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
async function queryByParcel(layerUrl, field, parcels, params) {
    const out = [];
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
const str = (v) => (v === null || v === undefined ? "" : String(v)).trim();
/** Street line as the county writes it: "1409 SE DELAWARE AVE APT 4". */
function situsLine(a) {
    return ["StreetNumber", "HouseFraction", "PreDirection", "StreetName", "StreetType",
        "PostDirection", "UnitType", "Unit"]
        .map((k) => str(a[k]))
        .filter(Boolean)
        .join(" ");
}
/** Comparison form: "BEL-AIRE" and "BEL AIRE", "TIMBER GREEN" and "TIMBERGREEN" agree. */
function normalizeAddress(line) {
    return line.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
/**
 * Pull every deed recorded since `since`, then everything needed to judge the
 * ones within the ingest radius of the church.
 */
async function fetchGisSnapshot(since, church, radiusMiles = exports.INGEST_RADIUS_MILES) {
    const day = since.toISOString().slice(0, 10);
    const deedFeatures = await queryAll(LAYER.parcel, {
        where: `LastDeededDate >= DATE '${day}'`,
        outFields: "ParcelNumber,LastDeededDate,LastDeededBook,LastDeededPage",
    });
    const deeds = deedFeatures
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
    const newest = deeds.reduce((best, d) => (d.deededAt <= now && (best === null || d.deededAt > best) ? d.deededAt : best), null);
    const centroids = new Map();
    const polys = await queryByParcel(LAYER.polygons, "Parcel_Number", [...new Set(deeds.map((d) => d.parcel))], { outFields: "Parcel_Number", returnCentroid: "true", outSR: "4326" });
    for (const f of polys) {
        if (!f.centroid)
            continue;
        const point = { lat: f.centroid.y, lon: f.centroid.x };
        if ((0, geocode_1.haversineDistanceMiles)(church.lat, church.lon, point.lat, point.lon) <= radiusMiles) {
            centroids.set(str(f.attributes.Parcel_Number), point);
        }
    }
    const near = [...centroids.keys()];
    const situs = new Map();
    for (const { attributes: a } of await queryByParcel(LAYER.situs, "ParcelNumber", near, {
        outFields: "*",
    })) {
        const parcel = str(a.ParcelNumber);
        if (situs.has(parcel) && !a.IsPrimary)
            continue;
        situs.set(parcel, {
            parcel,
            line: situsLine(a),
            city: str(a.CityName),
            zip: str(a.PostalCode),
        });
    }
    const classes = new Map();
    for (const { attributes: a } of await queryByParcel(LAYER.value, "ParcelNumber", near, {
        outFields: "ParcelNumber,ClassDescription",
    })) {
        classes.set(str(a.ParcelNumber), str(a.ClassDescription));
    }
    const owners = (await queryByParcel(LAYER.owners, "ParcelNumber", near, {
        outFields: "ParcelNumber,OwnerType,Name,Line1",
    })).map(({ attributes: a }) => ({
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
function centralDay(epochMs) {
    const [y, m, d] = new Date(epochMs)
        .toLocaleDateString("en-CA", { timeZone: "America/Chicago" })
        .split("-")
        .map(Number);
    return new Date(Date.UTC(y, m - 1, d));
}
/**
 * Judge each in-radius deed. Pure, so the filters are pinned by tests.
 */
function buildGisRecords(snap, church, fetchYear) {
    const ownersByParcel = new Map();
    for (const o of snap.owners) {
        const list = ownersByParcel.get(o.parcel) ?? [];
        list.push(o);
        ownersByParcel.set(o.parcel, list);
    }
    const counts = {
        deeds: snap.deeds.length,
        inRadius: 0,
        residential: 0,
        household: 0,
        ownerOccupied: 0,
    };
    const records = [];
    for (const deed of snap.deeds) {
        const point = snap.centroids.get(deed.parcel);
        const situs = snap.situs.get(deed.parcel);
        if (!point || !situs || !situs.line)
            continue;
        counts.inRadius++;
        const cls = snap.classes.get(deed.parcel) ?? "";
        if (!exports.RESIDENTIAL_CLASSES.has(cls))
            continue;
        counts.residential++;
        const owners = ownersByParcel.get(deed.parcel) ?? [];
        const onDeed = owners.filter((o) => o.type === "Deed" && o.name).map((o) => o.name);
        // A trust, trustee or company on title is re-titling or investment, not a
        // household moving in. Trustee rows only ever accompany a trust.
        if (onDeed.length === 0 ||
            onDeed.some(fetchTransfers_1.looksLikeEntity) ||
            owners.some((o) => o.type === "Trustee")) {
            continue;
        }
        counts.household++;
        // Mail sent to the property is our only sign the owner lives there; an
        // out-of-town or builder's mailing address is a landlord or a spec home.
        const home = normalizeAddress(situs.line);
        const livesThere = owners.some((o) => o.type === "Mail To" && o.line1 && normalizeAddress(o.line1) === home);
        if (!livesThere)
            continue;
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
            distanceMiles: (0, geocode_1.haversineDistanceMiles)(church.lat, church.lon, point.lat, point.lon),
            residenceType: cls,
            totalLivingArea: null,
            yearBuilt: null,
            quality1: "Recorded deed",
            geocodeStatus: "matched",
            fetchYear,
            // Same book-page key as the old exports, so a deed they already
            // delivered is recognised and never reported twice.
            sourceKey: deed.book && deed.page
                ? `${deed.book}-${deed.page}`
                : `parcel-${deed.parcel}-${deed.deededAt}`,
            source: "gis",
        });
    }
    return { records, counts };
}
//# sourceMappingURL=fetchGisDeeds.js.map