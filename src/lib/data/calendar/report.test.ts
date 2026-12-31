import { describe, it, expect } from "vitest";
import { Surface, Tour } from "../../../generated/prisma/client";
import type { PlannedEvent } from "./plan";
import { BLOCKING_KINDS, buildBlocking, diffCalendar, findOverlaps, formatReport, mergeForWrite, type ExistingEvent } from "./report";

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

describe("diffCalendar: keys and safety", () => {
  it("matches on tour AND name: a stored Challenger of the same name is not an ATP change", () => {
    const diff = diffCalendar([planned("Montpellier Open")], [existing("Montpellier Open", { tour: "CHALLENGER", tier: "CHALLENGER_125" })], ["ATP"]);
    expect(diff.changed).toHaveLength(0);
    expect(diff.added).toHaveLength(0);
    expect(diff.nameConflicts).toHaveLength(1);
    expect(buildBlocking({ issues: [], pageCounts: {}, minEvents: {}, existingCounts: {}, diff })[0]).toContain("already stored as a CHALLENGER");
  });

  it("a guessed draw size is not a change", () => {
    const p = { ...planned("A Open", { drawSize: 32 }), drawSource: "tier-default" as const };
    const diff = diffCalendar([p], [existing("A Open", { drawSize: 48 })], ["ATP"]);
    expect(diff.changed).toHaveLength(0);
    expect(diff.unchanged).toHaveLength(1);
  });

  it("a draw size from the page IS a change", () => {
    const diff = diffCalendar([planned("A Open", { drawSize: 32 })], [existing("A Open", { drawSize: 48 })], ["ATP"]);
    expect(diff.changed[0].changes).toEqual([{ field: "drawSize", from: "48", to: "32" }]);
  });

  it("treats a date move or suffix change as a possible rename, and blocks it when the event is in a saved schedule", () => {
    const diff = diffCalendar(
      [planned("X Challenger (Jan 11)", { startDate: d("2027-02-22"), endDate: d("2027-02-28") })],
      [existing("X Challenger (Feb 15)", { startDate: d("2027-02-15"), endDate: d("2027-02-21"), scheduleCount: 2 })],
      ["ATP"],
    );
    expect(diff.possibleRenames).toHaveLength(1);
    const blocking = buildBlocking({ issues: [], pageCounts: {}, minEvents: {}, existingCounts: {}, diff });
    expect(blocking[0]).toContain("2 saved schedule");
  });

  it("blocks any possible rename (a duplicate row otherwise), and it can be accepted only when no saved schedule uses it", () => {
    const diff = diffCalendar([planned("Madrid Open (ATP)")], [existing("Madrid Open")], ["ATP"]);
    expect(diff.possibleRenames).toHaveLength(1);
    const args = { issues: [], pageCounts: {}, minEvents: {}, existingCounts: {}, diff };
    expect(buildBlocking(args)[0]).toContain("[possible-rename]");
    expect(buildBlocking({ ...args, accept: ["possible-rename"] })).toEqual([]);
    const used = diffCalendar([planned("Madrid Open (ATP)")], [existing("Madrid Open", { scheduleCount: 1 })], ["ATP"]);
    expect(buildBlocking({ ...args, diff: used, accept: ["possible-rename"] })[0]).toContain("resolve by hand");
  });
});

describe("mergeForWrite: stored names, guesses and cities", () => {
  it("writes under the stored name so the loader updates the row instead of creating a duplicate", () => {
    const merged = mergeForWrite(planned("Auckland Open (ATP)"), existing("auckland open (atp)"));
    expect(merged.name).toBe("auckland open (atp)");
  });
  it("keeps a stored draw size when the page left it blank", () => {
    const p = { ...planned("A Open", { drawSize: 28 }), drawSource: "tier-default" as const };
    expect(mergeForWrite(p, existing("A Open", { drawSize: 48 })).drawSize).toBe(48);
  });
  it("does not reuse the old city's coordinates when the city changed", () => {
    const moved = planned("A Open", { city: "Toronto", lat: undefined, long: undefined, countryCode: undefined });
    const merged = mergeForWrite(moved, existing("A Open", { city: "Montreal", lat: 45.5, long: -73.6, countryCode: "CA" }));
    expect([merged.lat, merged.long]).toEqual([undefined, undefined]);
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
  it("does not block on team events or season finals", () => {
    expect(
      buildBlocking({
        ...base,
        issues: [
          { kind: "team-event", tour: "ATP", text: "Davis Cup" },
          { kind: "season-finals", tour: "ATP", text: "ATP Finals" },
        ],
      }),
    ).toEqual([]);
  });
  it("blocks an event left out as out-of-season and one with no country code, unless accepted", () => {
    const issues = [
      { kind: "out-of-season" as const, tour: "ATP", text: "Late Dec Open" },
      { kind: "no-country-code" as const, tour: "ATP", text: "Nassau Open" },
    ];
    expect(buildBlocking({ ...base, issues })).toHaveLength(2);
    expect(buildBlocking({ ...base, issues, accept: ["out-of-season", "no-country-code"] })).toEqual([]);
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
        diff: { added: [p], changed: [], unchanged: [], missingFromSource: [], possibleRenames: [], nameConflicts: [] },
        overlaps: [],
        oddStarts: [],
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

describe("buildBlocking: flagged rows", () => {
  const base = { pageCounts: { ATP: 58 }, minEvents: { ATP: 40 }, existingCounts: {} };
  it("blocks on every kind that can mean a missing or wrong event", () => {
    for (const kind of BLOCKING_KINDS) {
      if (kind === "page-error") continue;
      expect(buildBlocking({ ...base, issues: [{ kind, tour: "ATP", text: "x" }] })).toHaveLength(1);
    }
  });
  it("lets a person accept one kind explicitly", () => {
    const issues = [{ kind: "unknown-tier" as const, tour: "ATP", text: "x" }];
    expect(buildBlocking({ ...base, issues, accept: ["unknown-tier"] })).toEqual([]);
  });
  it("checks a page for a tour that was not requested", () => {
    expect(buildBlocking({ ...base, issues: [], pageCounts: { ATP: 58, WTA: 0 }, minEvents: { ATP: 40, WTA: 35 } })[0]).toContain("WTA: only 0 events");
  });
  it("includes validator errors", () => {
    expect(buildBlocking({ ...base, issues: [], validationErrors: ["tournament X: bad"] })).toEqual(["Validation: tournament X: bad"]);
  });
});

describe("findOverlaps", () => {
  it("lists a Slam or 1000 that overlaps another event on the same tour", () => {
    const a = planned("Canadian Open", { tier: "ATP_1000", startDate: d("2027-08-02"), endDate: d("2027-08-15") });
    const b = planned("Cincinnati Open", { tier: "ATP_1000", startDate: d("2027-08-09"), endDate: d("2027-08-22") });
    const c = planned("Other 250", { startDate: d("2027-08-09"), endDate: d("2027-08-15") });
    const out = findOverlaps([a, b, c]);
    expect(out).toHaveLength(3);
    expect(out[0]).toContain("Canadian Open");
  });
  it("ignores overlaps between 250s and across tours", () => {
    const a = planned("A 250");
    const b = planned("B 250");
    const w = planned("W 1000", { tour: Tour.WTA, tier: "WTA_1000" });
    expect(findOverlaps([a, b, w])).toEqual([]);
  });
});
