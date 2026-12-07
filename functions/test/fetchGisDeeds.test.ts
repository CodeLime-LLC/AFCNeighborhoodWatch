import { describe, it, expect, vi, afterEach } from "vitest";
import {
  arcgisQuery,
  buildGisRecords,
  centralDay,
  normalizeAddress,
  situsLine,
  GisSnapshot,
} from "../src/fetchGisDeeds";
import { SourceRetiredError } from "../src/fetchSales";

const church = { lat: 41.7322, lon: -93.6295 };
// 2026-12-02 09:15 Central, as the county stamps a recording.
const DEC2 = Date.UTC(2026, 11, 2, 15, 15);

function snap(overrides: Partial<GisSnapshot> = {}): GisSnapshot {
  return {
    deeds: [{ parcel: "P1", deededAt: DEC2, book: "20731", page: "249" }],
    centroids: new Map([["P1", { lat: 41.74, lon: -93.63 }]]),
    situs: new Map([["P1", { parcel: "P1", line: "222 NW ABBIE DR", city: "ANKENY", zip: "50023" }]]),
    classes: new Map([["P1", "Residential"]]),
    owners: [
      { parcel: "P1", type: "Deed", name: "COCKRILL, JEFFREY JR", line1: null },
      { parcel: "P1", type: "Mail To", name: "COCKRILL, JEFFREY JR", line1: "222 NW ABBIE DR" },
    ],
    ...overrides,
  };
}

describe("buildGisRecords", () => {
  it("keeps a household that receives mail at its new home", () => {
    const { records, counts } = buildGisRecords(snap(), church, 2026);
    expect(counts).toEqual({ deeds: 1, inRadius: 1, residential: 1, household: 1, ownerOccupied: 1 });
    expect(records[0]).toMatchObject({
      address: "222 NW ABBIE DR",
      buyer: "COCKRILL, JEFFREY JR",
      residenceType: "Residential",
      // Same book-page key as the retired exports, so nothing is re-sent.
      sourceKey: "20731-249",
      source: "gis",
      geocodeStatus: "matched",
    });
    expect(records[0].saleDate.toISOString()).toBe("2026-12-02T00:00:00.000Z");
    expect(records[0].distanceMiles).toBeGreaterThan(0);
  });

  it("joins everyone on the deed", () => {
    const s = snap();
    s.owners.push({ parcel: "P1", type: "Deed", name: "COCKRILL, ANNA", line1: null });
    expect(buildGisRecords(s, church, 2026).records[0].buyer).toBe(
      "COCKRILL, JEFFREY JR & COCKRILL, ANNA"
    );
  });

  it("drops commercial and apartment parcels", () => {
    for (const cls of ["Commercial", "Residential (MR R3+)", "Exempt Residential", ""]) {
      const s = snap({ classes: new Map([["P1", cls]]) });
      expect(buildGisRecords(s, church, 2026).records).toHaveLength(0);
    }
  });

  it("drops trusts and companies on title", () => {
    const trust = snap();
    trust.owners[0].name = "NIELSON FAMILY TRUST";
    expect(buildGisRecords(trust, church, 2026).records).toHaveLength(0);

    const trustee = snap();
    trustee.owners.push({ parcel: "P1", type: "Trustee", name: "SMITH, JO", line1: null });
    expect(buildGisRecords(trustee, church, 2026).records).toHaveLength(0);
  });

  it("drops an owner whose mail goes elsewhere (landlord, builder)", () => {
    const s = snap();
    s.owners[1].line1 = "2575 N ANKENY BLVD STE 211";
    const { records, counts } = buildGisRecords(s, church, 2026);
    expect(records).toHaveLength(0);
    expect(counts.household).toBe(1);
  });

  it("matches the mailing address despite punctuation and spacing", () => {
    const s = snap({
      situs: new Map([["P1", { parcel: "P1", line: "117 NE BEL-AIRE RD", city: "ANKENY", zip: "50021" }]]),
    });
    s.owners[1].line1 = "117 NE BEL AIRE RD";
    expect(buildGisRecords(s, church, 2026).records).toHaveLength(1);
  });

  it("skips a parcel outside the radius (no centroid kept) or with no address", () => {
    expect(buildGisRecords(snap({ centroids: new Map() }), church, 2026).records).toHaveLength(0);
    expect(buildGisRecords(snap({ situs: new Map() }), church, 2026).records).toHaveLength(0);
  });

  it("falls back to a parcel key when the deed has no book and page", () => {
    const s = snap({ deeds: [{ parcel: "P1", deededAt: DEC2, book: null, page: null }] });
    expect(buildGisRecords(s, church, 2026).records[0].sourceKey).toBe(`parcel-P1-${DEC2}`);
  });
});

describe("address helpers", () => {
  it("builds the situs line in county order", () => {
    expect(
      situsLine({ StreetNumber: 1409, PreDirection: "SE", StreetName: "DELAWARE", StreetType: "AVE", UnitType: "APT", Unit: "4", PostDirection: null })
    ).toBe("1409 SE DELAWARE AVE APT 4");
  });

  it("normalizes away everything but letters and digits", () => {
    expect(normalizeAddress("3505 SW Timber Green Rd")).toBe(normalizeAddress("3505 SW TIMBERGREEN RD"));
  });
});

describe("centralDay", () => {
  it("takes the calendar day in Central, not UTC", () => {
    // 11:30 PM Central on Dec 2 is already Dec 3 in UTC.
    expect(centralDay(Date.UTC(2026, 11, 3, 5, 30)).toISOString()).toBe("2026-12-02T00:00:00.000Z");
  });
});

describe("arcgisQuery", () => {
  const layer = "https://gis4.polkcountyiowa.gov/server/rest/services/Public/Polk_County_Parcels/MapServer/2";
  afterEach(() => vi.restoreAllMocks());

  it("reports a redirect as a retired source", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://example.gov/" } })
    );
    await expect(arcgisQuery(layer, { where: "1=1" })).rejects.toBeInstanceOf(SourceRetiredError);
  });

  it("surfaces an ArcGIS error body instead of treating it as no data", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ error: { code: 400, message: "Invalid query" } }), { status: 200 })
    );
    const p = arcgisQuery(layer, { where: "bad" }).catch((e) => e);
    await vi.runAllTimersAsync();
    const err = await p;
    vi.useRealTimers();
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain("Invalid query");
  });

  it("returns features", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ features: [{ attributes: { ParcelNumber: "P1" } }] }), { status: 200 })
    );
    const res = await arcgisQuery(layer, { where: "1=1" });
    expect(res.features?.[0].attributes.ParcelNumber).toBe("P1");
  });
});
