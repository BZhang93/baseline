import { describe, it, expect } from "vitest";
import { Surface, Tour } from "../../../generated/prisma/client";
import type { PlannedEvent } from "./plan";
import { buildBlocking, diffCalendar, formatReport, mergeForWrite, type ExistingEvent } from "./report";

const d = (s: string) => new Date(`${s}T00:00:00Z`);
function planned(name: string, over: Partial<PlannedEvent["input"]> = {}): PlannedEvent {
  return {
    input: {
      name,
      tour: Tour.ATP,
      tier: "ATP_250",
      edition: 2027,
      city: "Doha",
      country: "Qatar",
      countryCode: "QA",
      lat: 25.3,
      long: 51.5,
      surface: Surface.HARD,
      startDate: d("2027-02-15"),
      endDate: d("2027-02-21"),
      drawSize: 28,
      ...over,
    },
    articleTitle: null,
    cityTitles: [],
    geoSource: "database",
    drawSource: "page",
    pageName: name,
  };
}
function existing(name: string, over: Partial<ExistingEvent> = {}): ExistingEvent {
  return {
    id: name,
    name,
    tour: "ATP",
    tier: "ATP_250",
    city: "Doha",
    country: "Qatar",
    countryCode: "QA",
    lat: 25.3,
    long: 51.5,
    surface: "HARD",
    startDate: d("2027-02-15"),
    endDate: d("2027-02-21"),
    drawSize: 28,
    entryDeadline: null,
    scheduleCount: 0,
    ...over,
  };
}

describe("diffCalendar", () => {
  it("splits added, changed and unchanged by name", () => {
    const diff = diffCalendar(
      [planned("New Open"), planned("Moved Open", { startDate: d("2027-03-01"), endDate: d("2027-03-07") }), planned("Same Open")],
      [existing("Moved Open"), existing("Same Open")],
      ["ATP"],
    );
    expect(diff.added.map((p) => p.input.name)).toEqual(["New Open"]);
    expect(diff.unchanged.map((p) => p.input.name)).toEqual(["Same Open"]);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0].changes).toEqual([
      { field: "startDate", from: "2027-02-15", to: "2027-03-01" },
      { field: "endDate", from: "2027-02-21", to: "2027-03-07" },
    ]);
  });

  it("lists events missing from the page, only for the requested tours, and never as deletions", () => {
    const diff = diffCalendar(
      [planned("Kept Open")],
      [existing("Kept Open"), existing("Gone Open"), existing("Other Tour", { tour: "WTA" })],
      ["ATP"],
    );
    expect(diff.missingFromSource.map((e) => e.name)).toEqual(["Gone Open"]);
  });

  it("suggests a rename when an added and a missing event share city and start date", () => {
    const diff = diffCalendar([planned("Sponsor Qatar Open")], [existing("Qatar Open")], ["ATP"]);
    expect(diff.possibleRenames).toHaveLength(1);
    expect(diff.possibleRenames[0].from.name).toBe("Qatar Open");
  });

  it("counts case and accent differences in a name as the same event", () => {
    const diff = diffCalendar([planned("Mérida Open")], [existing("Merida open")], ["ATP"]);
    expect(diff.added).toHaveLength(0);
    expect(diff.unchanged).toHaveLength(1);
  });
});

describe("mergeForWrite", () => {
  it("never erases a stored value when the source has none", () => {
    const blank = planned("A Open", { lat: undefined, long: undefined, countryCode: undefined });
    const merged = mergeForWrite(blank, existing("A Open", { lat: 1, long: 2, countryCode: "QA", entryDeadline: d("2027-01-01") }));
    expect([merged.lat, merged.long, merged.countryCode]).toEqual([1, 2, "QA"]);
    expect(merged.entryDeadline).toEqual(d("2027-01-01"));
  });
  it("lets the source's value win when it has one", () => {
    const merged = mergeForWrite(planned("A Open", { lat: 9 }), existing("A Open", { lat: 1 }));
    expect(merged.lat).toBe(9);
  });
});

describe("buildBlocking", () => {
  const base = { issues: [], pageCounts: { ATP: 58 }, minEvents: { ATP: 40 }, existingCounts: {} };
  it("allows a healthy run", () => {
    expect(buildBlocking(base)).toEqual([]);
  });
  it("blocks on a duplicate, a missing category and a page error", () => {
    const out = buildBlocking({
      ...base,
      issues: [
        { kind: "duplicate", tour: "ATP", text: "x" },
        { kind: "no-category", tour: "ATP", text: "y" },
        { kind: "page-error", tour: "WTA", text: "z" },
      ],
    });
    expect(out).toHaveLength(3);
  });
  it("does not block on team events, finals or unknown tiers", () => {
    expect(
      buildBlocking({ ...base, issues: [{ kind: "team-event", tour: "ATP", text: "Davis Cup" }, { kind: "unknown-tier", tour: "ATP", text: "q" }] }),
    ).toEqual([]);
  });
  it("blocks when the page has too few events", () => {
    expect(buildBlocking({ ...base, pageCounts: { ATP: 12 } })[0]).toContain("only 12 events");
  });
  it("blocks a sharp drop against what is already imported", () => {
    expect(buildBlocking({ ...base, pageCounts: { ATP: 41 }, existingCounts: { ATP: 60 } })[0]).toContain("drop of more than 30%");
  });
});

describe("formatReport", () => {
  it("names the source revision, the counts and what was filled in", () => {
    const p = planned("New Open");
    const text = formatReport(
      {
        season: 2027,
        tours: ["ATP"],
        revisions: [{ title: "2027_ATP_Tour", revid: 123 }],
        diff: { added: [p], changed: [], unchanged: [], missingFromSource: [], possibleRenames: [] },
        issues: [{ kind: "team-event", tour: "ATP", text: "Davis Cup Finals" }],
        carriedForwardCategories: ["ATP ATP_250"],
        coverage: { ATP: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
        assumptions: { drawPrior: [], drawDefault: [], geoWikipedia: [], geoMissing: [] },
        blocking: [],
        pageCounts: { ATP: 1 },
      },
      "dry-run",
    );
    expect(text).toContain("DRY RUN (nothing written)");
    expect(text).toContain("2027_ATP_Tour rev 123");
    expect(text).toContain("CC BY-SA");
    expect(text).toContain("1 to add");
    expect(text).toContain("[team-event] ATP: Davis Cup Finals");
    expect(text).toContain("carried forward");
  });
});
