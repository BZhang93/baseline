import { describe, it, expect } from "vitest";
import { Surface, Tour } from "../../../generated/prisma/client";
import { makeGeoLookup, type GeoRow } from "./geo";
import { buildCategories, planTournaments } from "./plan";
import type { RawEvent } from "./wikitext";

const d = (s: string) => new Date(`${s}T00:00:00Z`);
function raw(over: Partial<RawEvent> & { displayName: string }): RawEvent {
  return {
    tour: "ATP",
    articleTitle: null,
    city: "Doha",
    cityTitles: ["Doha"],
    countryName: "Qatar",
    tierLabel: "ATP 250",
    tier: "ATP_250",
    surface: Surface.HARD,
    indoor: false,
    drawSize: 28,
    startDate: d("2027-02-15"),
    endDate: d("2027-02-21"),
    ...over,
  };
}
const geoRows: GeoRow[] = [
  { city: "Doha", country: "Qatar", countryCode: "QA", lat: 25.3, long: 51.5 },
  { city: "Washington", country: "United States", countryCode: "US", lat: 38.9, long: -77 },
  { city: "Mason", country: "United States", countryCode: "US", lat: 39.36, long: -84.3 },
  { city: "Prague", country: "Czechia", countryCode: "CZ", lat: 50.07, long: 14.43 },
];
const ctx = (prior: [string, number][] = []) => ({
  season: 2027,
  geo: makeGeoLookup(geoRows),
  priorDrawSizes: new Map(prior),
});

describe("planTournaments: names", () => {
  it("suffixes an event that is on both tours with (ATP) / (WTA)", () => {
    const { planned } = planTournaments(
      [raw({ displayName: "Qatar Open" }), raw({ displayName: "Qatar Open", tour: "WTA", tier: "WTA_1000" })],
      ctx(),
    );
    expect(planned.map((p) => p.input.name)).toEqual(["Qatar Open (ATP)", "Qatar Open (WTA)"]);
    expect(planned.map((p) => p.input.tour)).toEqual([Tour.ATP, Tour.WTA]);
  });

  it("labels repeat events at one venue with their start date", () => {
    const { planned } = planTournaments(
      [
        raw({ displayName: "Antalya Challenger", startDate: d("2027-01-04"), endDate: d("2027-01-10") }),
        raw({ displayName: "Antalya Challenger", startDate: d("2027-01-11"), endDate: d("2027-01-17") }),
      ],
      ctx(),
    );
    expect(planned.map((p) => p.input.name)).toEqual(["Antalya Challenger (Jan 4)", "Antalya Challenger (Jan 11)"]);
  });

  it("blocks a name that is still a duplicate", () => {
    const e = raw({ displayName: "Same Open" });
    const { planned, issues } = planTournaments([e, { ...e }], ctx());
    expect(planned).toHaveLength(1);
    expect(issues.map((i) => i.kind)).toContain("duplicate");
  });
});

describe("planTournaments: places", () => {
  it("uses the app's spelling for city and country and finds stored coordinates", () => {
    const { planned } = planTournaments(
      [raw({ displayName: "Prague Open", city: "Prague", countryName: "Czech Republic", cityTitles: ["Prague"] })],
      ctx(),
    );
    const p = planned[0];
    expect(p.input.country).toBe("Czechia");
    expect(p.input.countryCode).toBe("CZ");
    expect(p.input.lat).toBeCloseTo(50.07);
    expect(p.geoSource).toBe("database");
  });

  it("maps Washington, D.C. and Cincinnati to the cities already stored", () => {
    const { planned } = planTournaments(
      [
        raw({ displayName: "Washington Open", city: "Washington, D.C.", countryName: "United States" }),
        raw({ displayName: "Cincinnati Open", city: "Cincinnati", countryName: "United States" }),
      ],
      ctx(),
    );
    expect(planned.map((p) => p.input.city)).toEqual(["Washington", "Mason"]);
    expect(planned.every((p) => p.geoSource === "database")).toBe(true);
  });

  it("marks a new city 'missing' (and keeps the country code) instead of inventing coordinates", () => {
    const { planned } = planTournaments(
      [raw({ displayName: "Lyon Open", city: "Lyon", countryName: "France", cityTitles: ["Lyon"] })],
      ctx(),
    );
    expect(planned[0].geoSource).toBe("missing");
    expect(planned[0].input.lat).toBeUndefined();
    expect(planned[0].input.countryCode).toBe("FR");
  });
});

describe("planTournaments: guards", () => {
  it("reports, and does not import, an event that starts outside the season", () => {
    const { planned, issues } = planTournaments(
      [raw({ displayName: "Late Dec Open", startDate: d("2026-12-28"), endDate: d("2027-01-03") })],
      ctx(),
    );
    expect(planned).toHaveLength(0);
    expect(issues[0].kind).toBe("out-of-season");
  });

  it("flags a country with no known code instead of storing it silently", () => {
    const { planned, issues } = planTournaments(
      [raw({ displayName: "Nassau Open", city: "Nassau", countryName: "Bahamas", cityTitles: ["Nassau"] })],
      ctx(),
    );
    expect(planned[0].input.countryCode).toBeUndefined();
    expect(issues).toContainEqual(expect.objectContaining({ kind: "no-country-code" }));
  });
});

describe("planTournaments: draw size", () => {
  it("keeps a draw size already stored for the event over any fallback", () => {
    const c = { ...ctx([["a open", 99]]), existingDrawSizes: new Map([["a open", 28]]) };
    const { planned } = planTournaments([raw({ displayName: "A Open", drawSize: null })], c);
    expect([planned[0].input.drawSize, planned[0].drawSource]).toEqual([28, "stored"]);
  });
  it("finds last season's size under the disambiguated name too", () => {
    const { planned } = planTournaments(
      [raw({ displayName: "Madrid Open", tour: "WTA", tier: "WTA_1000", drawSize: null }), raw({ displayName: "Madrid Open" })],
      ctx([["madrid open (wta)", 96]]),
    );
    const wta = planned.find((p) => p.input.name === "Madrid Open (WTA)")!;
    expect([wta.input.drawSize, wta.drawSource]).toEqual([96, "prior-year"]);
  });
  it("keeps the page's draw size", () => {
    const { planned } = planTournaments([raw({ displayName: "A Open", drawSize: 48 })], ctx());
    expect([planned[0].input.drawSize, planned[0].drawSource]).toEqual([48, "page"]);
  });
  it("falls back to last season's event of the same name, flagged", () => {
    const { planned } = planTournaments([raw({ displayName: "Wuhan Open", drawSize: null })], ctx([["wuhan open", 64]]));
    expect([planned[0].input.drawSize, planned[0].drawSource]).toEqual([64, "prior-year"]);
  });
  it("otherwise uses the tier's typical size, flagged", () => {
    const { planned } = planTournaments([raw({ displayName: "B Open", drawSize: null, tier: "ATP_500" })], ctx());
    expect([planned[0].input.drawSize, planned[0].drawSource]).toEqual([32, "tier-default"]);
  });
});

describe("country codes", () => {
  it("knows countries that host tour events", () => {
    const geo = makeGeoLookup([]);
    for (const [country, code] of [["Ireland", "IE"], ["Saudi Arabia", "SA"], ["Costa Rica", "CR"], ["Bosnia and Herzegovina", "BA"]]) {
      expect(geo.countryCode(country)).toBe(code);
    }
  });
});

describe("buildCategories", () => {
  const row = (season: number, tier = "ATP_250", w = 250) => ({
    tour: Tour.ATP,
    tier,
    season,
    pointsByRound: { W: w },
    prizeMoneyByRound: { W: 1000 },
    currency: "USD",
    source: "curated",
  });
  const used = [{ tour: Tour.ATP, tier: "ATP_250" }];

  it("carries last season's table forward and labels it an estimate", () => {
    const r = buildCategories(used, 2027, [row(2026)]);
    expect(r.categories[0]).toMatchObject({ season: 2027, pointsByRound: { W: 250 } });
    expect(r.categories[0].source).toContain("estimate");
    expect(r.carriedForward).toEqual(["ATP ATP_250"]);
  });
  it("passes an existing table for the season through unchanged", () => {
    const r = buildCategories(used, 2027, [row(2026), row(2027, "ATP_250", 300)]);
    expect(r.categories[0].pointsByRound).toEqual({ W: 300 });
    expect(r.carriedForward).toEqual([]);
  });
  it("blocks a tier with no table to carry forward", () => {
    const r = buildCategories([{ tour: Tour.ATP, tier: "CHALLENGER_175" }], 2027, [row(2026)]);
    expect(r.categories).toHaveLength(0);
    expect(r.issues[0].kind).toBe("no-category");
  });
});

import { normalizeKey } from "./text";
describe("normalizeKey", () => {
  it("treats curly and straight apostrophes alike, and ignores accents and case", () => {
    expect(normalizeKey("\u2019s-Hertogenbosch")).toBe(normalizeKey("'s-Hertogenbosch"));
    expect(normalizeKey("Mérida Open")).toBe("merida open");
  });
});
