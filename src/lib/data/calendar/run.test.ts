import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Tour } from "../../../generated/prisma/client";
import type { FetchFn, PageSnapshot } from "./fetch";
import { fetchWikitext } from "./fetch";
import { geocodeTitles } from "./geocode";
import {
  calendarSource,
  checkReviewedRevisions,
  parseRevisions,
  planCalendarImport,
  type CalendarDeps,
  type CategoryRow,
} from "./run";
import type { ExistingEvent } from "./report";
import { validateLoadedData } from "../validate";

const fx = (n: string) => readFileSync(join(__dirname, "../__fixtures__", n), "utf8");
const PAGES: Record<string, string> = {
  "2027_ATP_Tour": fx("wikipedia-2027-atp-excerpt.wikitext"),
  "2027_WTA_Tour": fx("wikipedia-2027-wta-excerpt.wikitext"),
};

// A fake Wikipedia: serves the saved pages and a coordinate for every article.
function fakeFetch(opts: { missing?: string[]; noCoords?: boolean } = {}): FetchFn {
  return async (url) => {
    const u = new URL(url);
    if (u.searchParams.get("action") === "parse") {
      const page = u.searchParams.get("page")!;
      if (opts.missing?.includes(page)) {
        return { ok: true, status: 200, json: async () => ({ error: { code: "missingtitle", info: "no page" } }) };
      }
      return { ok: true, status: 200, json: async () => ({ parse: { revid: page.includes("ATP") ? 111 : 222, wikitext: PAGES[page] } }) };
    }
    const titles = u.searchParams.get("titles")!.split("|");
    return {
      ok: true,
      status: 200,
      json: async () => ({
        query: { pages: titles.map((t) => ({ title: t, coordinates: opts.noCoords ? undefined : [{ lat: 10, lon: 20 }] })) },
      }),
    };
  };
}

const row = (tour: Tour, tier: string, season: number): CategoryRow => ({
  tour,
  tier,
  season,
  pointsByRound: { W: 100, F: 60 },
  prizeMoneyByRound: { W: 1000, F: 500 },
  currency: "USD",
  source: "curated",
});
const categories2026: CategoryRow[] = [
  ...["ATP_250", "ATP_500", "ATP_1000", "GRAND_SLAM"].map((t) => row(Tour.ATP, t, 2026)),
  ...["WTA_250", "WTA_500", "WTA_1000", "GRAND_SLAM"].map((t) => row(Tour.WTA, t, 2026)),
];

function deps(over: { existing?: ExistingEvent[]; fetchFn?: FetchFn; saved?: PageSnapshot[] } = {}): CalendarDeps {
  return {
    fetchFn: over.fetchFn ?? fakeFetch(),
    saveSnapshot: (s) => void over.saved?.push(s),
    db: {
      existingEvents: async () => over.existing ?? [],
      priorEvents: async () => [],
      geoRows: async () => [],
      categories: async () => categories2026,
    },
  };
}
const small = { ATP: 1, WTA: 1 }; // the saved excerpts are small pages

describe("planCalendarImport", () => {
  it("plans every singles event from both pages and writes nothing by itself", async () => {
    const { report, writes } = await planCalendarImport({ season: 2027, tours: ["atp", "wta"], minEvents: small }, deps());
    expect(report.diff.added).toHaveLength(22);
    expect(report.blocking).toEqual([]);
    expect(writes.tournaments).toHaveLength(22);
    expect(report.revisions).toEqual([
      { title: "2027_ATP_Tour", revid: 111 },
      { title: "2027_WTA_Tour", revid: 222 },
    ]);
  });

  it("keeps the raw page and its revision for reproducibility", async () => {
    const saved: PageSnapshot[] = [];
    await planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small }, deps({ saved }));
    expect(saved.map((s) => [s.title, s.revid])).toEqual([["2027_ATP_Tour", 111], ["2027_WTA_Tour", 222]]);
    expect(saved[0].wikitext).toContain("== Schedule ==");
  });

  it("only plans the requested tour, but still names shared events apart", async () => {
    const { report, writes } = await planCalendarImport({ season: 2027, tours: ["wta"], minEvents: small }, deps());
    expect(report.diff.added.every((p) => p.input.tour === Tour.WTA)).toBe(true);
    expect(writes.tournaments.map((t) => t.name)).toContain("Brisbane International (WTA)");
  });

  it("a second run on the same data changes nothing", async () => {
    const first = await planCalendarImport({ season: 2027, tours: ["atp", "wta"], minEvents: small }, deps());
    const stored: ExistingEvent[] = first.writes.tournaments.map((t) => ({
      id: t.name,
      name: t.name,
      tour: t.tour,
      tier: t.tier,
      city: t.city,
      country: t.country,
      countryCode: t.countryCode ?? null,
      lat: t.lat ?? null,
      long: t.long ?? null,
      surface: t.surface,
      startDate: t.startDate,
      endDate: t.endDate,
      drawSize: t.drawSize,
      entryDeadline: null,
      scheduleCount: 0,
    }));
    const second = await planCalendarImport({ season: 2027, tours: ["atp", "wta"], minEvents: small }, deps({ existing: stored }));
    expect(second.report.diff.added).toHaveLength(0);
    expect(second.report.diff.changed).toHaveLength(0);
    expect(second.report.diff.unchanged).toHaveLength(22);
    expect(second.writes.tournaments).toHaveLength(0);
    expect(second.writes.categories).toHaveLength(0);
  });

  it("reports a moved event and a protected one without deleting anything", async () => {
    const first = await planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small }, deps());
    const t = first.writes.tournaments;
    const stored: ExistingEvent[] = t.map((x) => ({
      id: x.name, name: x.name, tour: x.tour, tier: x.tier, city: x.city, country: x.country,
      countryCode: x.countryCode ?? null, lat: x.lat ?? null, long: x.long ?? null, surface: x.surface,
      startDate: x.startDate, endDate: x.endDate, drawSize: x.drawSize, entryDeadline: null,
      scheduleCount: x.name === "Doha Open" ? 2 : 0,
    }));
    stored[0] = { ...stored[0], startDate: new Date("2027-01-05T00:00:00Z") }; // the DB has an old date
    stored.push({ ...stored[1], id: "x", name: "Doha Open", scheduleCount: 2 }); // in saved schedules, not on the page
    const r = await planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small }, deps({ existing: stored }));
    expect(r.report.diff.changed).toHaveLength(1);
    expect(r.report.diff.missingFromSource.map((e) => [e.name, e.scheduleCount])).toEqual([["Doha Open", 2]]);
    expect(r.writes.tournaments.map((x) => x.name)).toEqual([stored[0].name]); // missing events are never in the write set
  });

  it("stops the tour import when a page is missing", async () => {
    const { report } = await planCalendarImport(
      { season: 2027, tours: ["atp", "wta"], minEvents: small },
      deps({ fetchFn: fakeFetch({ missing: ["2027_WTA_Tour"] }) }),
    );
    expect(report.blocking.join(" ")).toContain("WTA");
    expect(report.blocking.join(" ")).toContain("missingtitle");
    expect(report.blocking.join(" ")).toContain("not reliable");
  });

  it("blocks when a page parses to far fewer events than expected", async () => {
    const { report } = await planCalendarImport({ season: 2027, tours: ["atp"] }, deps());
    expect(report.blocking.join(" ")).toContain("only 12 events");
  });

  it("looks up coordinates for a new city and flags them", async () => {
    const { report } = await planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small }, deps());
    expect(report.assumptions.geoWikipedia.length).toBeGreaterThan(0);
    expect(report.assumptions.geoMissing).toHaveLength(0);
    const { report: r2 } = await planCalendarImport(
      { season: 2027, tours: ["atp"], minEvents: small },
      deps({ fetchFn: fakeFetch({ noCoords: true }) }),
    );
    expect(r2.assumptions.geoMissing.length).toBeGreaterThan(0); // never invented
  });

  it("produces data the existing validator accepts", async () => {
    const { writes } = await planCalendarImport({ season: 2027, tours: ["atp", "wta"], minEvents: small }, deps());
    const data = { ...writes, rankings: [], tournaments: writes.tournaments };
    const v = validateLoadedData(data, { expectedSeason: 2027 });
    expect(v.errors).toEqual([]);
    expect(calendarSource("t", writes).name).toBe("t");
  });
});

describe("reviewed revisions", () => {
  const actual = [{ title: "2027_ATP_Tour", revid: 111 }, { title: "2027_WTA_Tour", revid: 222 }];
  it("accepts exactly the reviewed revisions", () => {
    expect(checkReviewedRevisions(actual, { "2027_ATP_Tour": 111, "2027_WTA_Tour": 222 })).toEqual([]);
  });
  it("refuses a page edited since the dry run", () => {
    const p = checkReviewedRevisions(actual, { "2027_ATP_Tour": 111, "2027_WTA_Tour": 221 });
    expect(p).toHaveLength(1);
    expect(p[0]).toContain("changed since the dry run");
  });
  it("refuses when no revision was given", () => {
    expect(checkReviewedRevisions(actual, {})).toHaveLength(2);
  });
  it("parses the --revisions argument and rejects garbage", () => {
    expect(parseRevisions("A=1,B=2")).toEqual({ A: 1, B: 2 });
    expect(() => parseRevisions("A:1")).toThrow("cannot read");
  });
});

describe("page health applies to every fetched page", () => {
  it("blocks an ATP-only run when the WTA page loads but parses to nothing", async () => {
    const f = fakeFetch();
    const broken: FetchFn = async (url, init) => {
      const u = new URL(url);
      if (u.searchParams.get("action") === "parse" && u.searchParams.get("page") === "2027_WTA_Tour") {
        return { ok: true, status: 200, json: async () => ({ parse: { revid: 5, wikitext: "== Schedule ==\nnothing here" } }) };
      }
      return f(url, init);
    };
    const { report } = await planCalendarImport({ season: 2027, tours: ["atp"], minEvents: { ATP: 1, WTA: 35 } }, deps({ fetchFn: broken }));
    expect(report.blocking.join(" ")).toContain("WTA: only 0 events");
  });

  it("blocks a write when a flagged row could be a missing event, unless accepted", async () => {
    const bad = PAGES["2027_ATP_Tour"].replaceAll("ATP 250<br", "ATP 125<br");
    const f = fakeFetch();
    const patched: FetchFn = async (url, init) => {
      const u = new URL(url);
      if (u.searchParams.get("action") === "parse" && u.searchParams.get("page") === "2027_ATP_Tour") {
        return { ok: true, status: 200, json: async () => ({ parse: { revid: 9, wikitext: bad } }) };
      }
      return f(url, init);
    };
    const run = (accept?: string[]) =>
      planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small, accept }, deps({ fetchFn: patched }));
    expect((await run()).report.blocking.join(" ")).toContain("[unknown-tier]");
    expect((await run(["unknown-tier"])).report.blocking.join(" ")).not.toContain("[unknown-tier]");
  });
});

describe("failures that must not crash or mislead", () => {
  it("a network failure while looking up coordinates leaves the cities flagged as missing", async () => {
    const f = fakeFetch();
    const dropped: FetchFn = async (url, init) => {
      if (new URL(url).searchParams.get("action") === "query") throw new Error("network down");
      return f(url, init);
    };
    const { report } = await planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small }, deps({ fetchFn: dropped }));
    expect(report.assumptions.geoMissing.length).toBeGreaterThan(0);
    expect(report.diff.added.length).toBeGreaterThan(0);
  });

  it("blocks a write when a lookup failed and an event would have no coordinates", async () => {
    const f = fakeFetch({ noCoords: true });
    const run = (accept?: string[]) =>
      planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small, accept }, deps({ fetchFn: f }));
    const blocked = await run();
    expect(blocked.report.blocking.join(" ")).toContain("[no-coordinates]");
    expect((await run(["no-coordinates"])).report.blocking.join(" ")).not.toContain("[no-coordinates]");
  });

  it("a re-run fills in coordinates that an earlier write left empty", async () => {
    const first = await planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small }, deps());
    const stored: ExistingEvent[] = first.writes.tournaments.map((t) => ({
      id: t.name, name: t.name, tour: t.tour, tier: t.tier, city: t.city, country: t.country,
      countryCode: t.countryCode ?? null, lat: null, long: null, surface: t.surface,
      startDate: t.startDate, endDate: t.endDate, drawSize: t.drawSize, entryDeadline: null, scheduleCount: 0,
    }));
    const again = await planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small }, deps({ existing: stored }));
    expect(again.report.diff.added).toHaveLength(0);
    expect(again.report.diff.changed.length).toBe(stored.length);
    expect(again.report.diff.changed[0].changes.map((c) => c.field)).toEqual(["coordinates"]);
    expect(again.writes.tournaments.every((t) => t.lat != null && t.long != null)).toBe(true);
  });

  it("a write uses only the coordinates the dry run saved and makes no lookup", async () => {
    const f = fakeFetch();
    let lookups = 0;
    const counting: FetchFn = async (url, init) => {
      if (new URL(url).searchParams.get("action") === "query") lookups++;
      return f(url, init);
    };
    // Dry run: live lookup, results saved.
    let saved: Record<string, { lat: number; long: number }> = {};
    const dry = await planCalendarImport(
      { season: 2027, tours: ["atp"], minEvents: small },
      { ...deps({ fetchFn: counting }), geo: { cached: null, save: (m) => (saved = m) } },
    );
    expect(lookups).toBeGreaterThan(0);
    expect(Object.keys(saved).length).toBeGreaterThan(0);
    expect(dry.report.blocking).toEqual([]);

    // Write: only the saved file. No query is made, and the coordinates match.
    lookups = 0;
    const write = await planCalendarImport(
      { season: 2027, tours: ["atp"], minEvents: small },
      { ...deps({ fetchFn: counting }), geo: { cached: saved } },
    );
    expect(lookups).toBe(0);
    expect(write.report.blocking).toEqual([]);
    expect(write.writes.tournaments.map((t) => [t.lat, t.long])).toEqual(dry.writes.tournaments.map((t) => [t.lat, t.long]));

    // With nothing saved, a write cannot invent coordinates: it blocks.
    const empty = await planCalendarImport(
      { season: 2027, tours: ["atp"], minEvents: small },
      { ...deps({ fetchFn: counting }), geo: { cached: {} } },
    );
    expect(empty.report.blocking.join(" ")).toContain("[no-coordinates]");
  });

  it("retries a failed coordinate lookup once", async () => {
    let calls = 0;
    const flaky: FetchFn = async () => {
      calls++;
      if (calls === 1) throw new Error("blip");
      return { ok: true, status: 200, json: async () => ({ query: { pages: [{ title: "X", coordinates: [{ lat: 1, lon: 2 }] }] } }) };
    };
    const m = await geocodeTitles(["X"], flaky);
    expect(calls).toBe(2);
    expect(m.get("X")).toEqual({ lat: 1, long: 2 });
  });

  it("a failure saving the raw page stops the run with its own message, not a page-error", async () => {
    const d = deps();
    d.saveSnapshot = () => {
      throw new Error("EACCES");
    };
    await expect(planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small }, d)).rejects.toThrow(
      "Could not save the raw page 2027_ATP_Tour: EACCES",
    );
  });

  it("a missing points/prize table only blocks when an event of that tier would be written", async () => {
    // Everything for WTA is already stored, so nothing needs a WTA table.
    const first = await planCalendarImport({ season: 2027, tours: ["wta"], minEvents: small }, deps());
    const stored: ExistingEvent[] = first.writes.tournaments.map((t) => ({
      id: t.name, name: t.name, tour: t.tour, tier: t.tier, city: t.city, country: t.country,
      countryCode: t.countryCode ?? null, lat: t.lat ?? null, long: t.long ?? null, surface: t.surface,
      startDate: t.startDate, endDate: t.endDate, drawSize: t.drawSize, entryDeadline: null, scheduleCount: 0,
    }));
    const noWta = { ...deps({ existing: stored }), db: { ...deps({ existing: stored }).db, categories: async () => categories2026.filter((c) => c.tour !== Tour.WTA) } };
    const r = await planCalendarImport({ season: 2027, tours: ["wta"], minEvents: small }, noWta);
    expect(r.report.blocking.join(" ")).not.toContain("points/prize");
    // ...but a new WTA event with no table does block.
    const empty = { ...deps(), db: { ...deps().db, categories: async () => categories2026.filter((c) => c.tour !== Tour.WTA) } };
    const r2 = await planCalendarImport({ season: 2027, tours: ["wta"], minEvents: small }, empty);
    expect(r2.report.blocking.join(" ")).toContain("[no-category]");
  });

  it("blocks when a stored event would be duplicated by a name that gains a suffix", async () => {
    const first = await planCalendarImport({ season: 2027, tours: ["atp", "wta"], minEvents: small }, deps());
    const t = first.writes.tournaments.find((x) => x.name === "Brisbane International (ATP)")!;
    const stored: ExistingEvent[] = [{
      id: "1", name: "Brisbane International", tour: t.tour, tier: t.tier, city: t.city, country: t.country,
      countryCode: null, lat: null, long: null, surface: t.surface, startDate: t.startDate, endDate: t.endDate,
      drawSize: t.drawSize, entryDeadline: null, scheduleCount: 0,
    }];
    const r = await planCalendarImport({ season: 2027, tours: ["atp"], minEvents: small }, deps({ existing: stored }));
    expect(r.report.blocking.join(" ")).toContain("[possible-rename]");
  });
});

describe("fetchWikitext / geocodeTitles", () => {
  it("returns the text and revision id", async () => {
    const s = await fetchWikitext("2027_ATP_Tour", fakeFetch());
    expect([s.title, s.revid]).toEqual(["2027_ATP_Tour", 111]);
  });
  it("throws on an HTTP error", async () => {
    const bad: FetchFn = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await expect(fetchWikitext("x", bad)).rejects.toThrow("503");
  });
  it("follows redirects when geocoding", async () => {
    const f: FetchFn = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        query: {
          redirects: [{ from: "Old City", to: "New City" }],
          pages: [{ title: "New City", coordinates: [{ lat: 1.5, lon: 2.5 }] }],
        },
      }),
    });
    const m = await geocodeTitles(["Old City"], f);
    expect(m.get("Old City")).toEqual({ lat: 1.5, long: 2.5 });
  });
});
