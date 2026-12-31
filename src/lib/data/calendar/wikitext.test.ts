import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Surface } from "../../../generated/prisma/client";
import { parseCalendarPage, stripNoise } from "./wikitext";
import { ATP_PAGE, WTA_PAGE } from "./pages";

const fx = (n: string) => readFileSync(join(__dirname, "../__fixtures__", n), "utf8");
const iso = (d: Date) => d.toISOString().slice(0, 10);

describe("parseCalendarPage: ATP page (saved excerpt, 2027)", () => {
  const { events, issues } = parseCalendarPage(fx("wikipedia-2027-atp-excerpt.wikitext"), ATP_PAGE, 2027);
  const by = (n: string) => events.find((e) => e.displayName === n)!;

  it("reads every singles event in the excerpt", () => {
    expect(events).toHaveLength(12);
  });

  it("uses the week cell as the Monday start and runs a single week to Sunday", () => {
    const b = by("Brisbane International");
    expect([iso(b.startDate), iso(b.endDate)]).toEqual(["2027-01-04", "2027-01-10"]);
  });

  it("runs a two-week event from the first week to the end of the last", () => {
    const iw = by("Indian Wells Open");
    expect([iso(iw.startDate), iso(iw.endDate)]).toEqual(["2027-03-01", "2027-03-14"]);
    expect(iso(by("Australian Open").endDate)).toBe("2027-01-31");
  });

  it("maps tier labels to the app's tier names", () => {
    expect(by("Brisbane International").tier).toBe("ATP_250");
    expect(by("Indian Wells Open").tier).toBe("ATP_1000");
    expect(by("Australian Open").tier).toBe("GRAND_SLAM");
  });

  it("reads surface, indoor and draw size", () => {
    const paris = by("Paris Masters");
    expect(paris.surface).toBe(Surface.HARD);
    expect(paris.indoor).toBe(true);
    expect(paris.drawSize).toBe(56);
    expect(by("Romanian Open").surface).toBe(Surface.CLAY);
    expect(by("Hong Kong Open").drawSize).toBe(28);
  });

  it("splits city and country and keeps the city's article for geocoding", () => {
    const iw = by("Indian Wells Open");
    expect(iw.city).toBe("Indian Wells");
    expect(iw.countryName).toBe("United States");
    expect(iw.cityTitles).toContain("Indian Wells, California");
  });

  it("reports team events and season finals instead of importing or dropping them", () => {
    expect(issues).toContainEqual({ kind: "team-event", tour: "ATP", text: "United Cup" });
    expect(issues).toContainEqual({ kind: "season-finals", tour: "ATP", text: "ATP Finals" });
    expect(issues).toContainEqual({ kind: "team-event", tour: "ATP", text: "Davis Cup Finals" });
    expect(events.some((e) => /cup|finals/i.test(e.displayName))).toBe(false);
  });
});

describe("parseCalendarPage: WTA page (saved excerpt, 2027)", () => {
  const { events, issues } = parseCalendarPage(fx("wikipedia-2027-wta-excerpt.wikitext"), WTA_PAGE, 2027);
  const by = (n: string) => events.find((e) => e.displayName === n)!;

  it("reads the 'Apr 12' date order and a two-week 1000", () => {
    expect(iso(by("Stuttgart Open").startDate)).toBe("2027-04-12");
    expect([iso(by("Madrid Open").startDate), iso(by("Madrid Open").endDate)]).toEqual(["2027-04-19", "2027-05-02"]);
  });

  it("leaves a blank draw size null instead of guessing", () => {
    expect(by("Stuttgart Open").drawSize).toBeNull();
  });

  it("reads 'singles/doubles' draws and indoor clay", () => {
    expect(by("Brisbane International").drawSize).toBe(48);
    expect(by("Upper Austria Ladies Linz").indoor).toBe(true);
    expect(by("Upper Austria Ladies Linz").surface).toBe(Surface.CLAY);
  });

  it("flags the United Cup as a team event", () => {
    expect(issues).toContainEqual({ kind: "team-event", tour: "WTA", text: "United Cup" });
  });
});

describe("parseCalendarPage: edge cases", () => {
  const table = (rows: string) => `== Schedule ==
=== January ===
{| class="wikitable"
! Week
|-
${rows}
|}
== See also ==`;
  const event = (name: string, tier: string, extra = "") =>
    `| style="background:#FFFFFF;" |[[${name}]]<br/>\n[[Doha]], Qatar<br/>\n${tier}<br/>\nHard –  – 32S${extra}`;

  it("ignores citations whose text contains pipes", () => {
    const wt = table(`| rowspan="2" |4 Jan\n${event("Alpha Open", "ATP 250", '<ref name="x">{{cite web |title=A | B |url=u}}</ref>')}\n|\n|`);
    const { events } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events.map((e) => e.displayName)).toEqual(["Alpha Open"]);
    expect(stripNoise("a<ref>{{x|y}}</ref>b")).toBe("ab");
  });

  it("gives a second event in the same week group that week's dates", () => {
    const wt = table(`| rowspan="2" |11 Jan\n${event("Alpha Open", "ATP 250")}\n|-\n${event("Beta Open", "ATP 500")}`);
    const { events } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events.map((e) => iso(e.startDate))).toEqual(["2027-01-11", "2027-01-11"]);
  });

  it("flags an unknown tier rather than importing it", () => {
    const wt = table(`| |4 Jan\n${event("Gamma Open", "ATP 125")}`);
    const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events).toHaveLength(0);
    expect(issues[0].kind).toBe("unknown-tier");
  });

  it("flags an event that has no week date", () => {
    const wt = table(`${event("Delta Open", "ATP 250")}`);
    const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events).toHaveLength(0);
    expect(issues).toContainEqual({ kind: "no-date", tour: "ATP", text: "Delta Open" });
  });

  it("puts December dates in a January table in the previous year", () => {
    const wt = table(`| |28 Dec\n${event("Epsilon Open", "ATP 250")}`);
    const { events } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(iso(events[0].startDate)).toBe("2026-12-28");
  });

  it("takes geocoding titles from the city only, never the country", () => {
    const wt = table(`| |4 Jan\n| style="background:#FFFFFF;" |[[Zeta Open]]<br/>\n[[Indian Wells, California|Indian Wells]], [[United States]]<br/>\nATP 250<br/>\nHard –  – 32S`);
    const { events } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events[0].city).toBe("Indian Wells");
    expect(events[0].countryName).toBe("United States");
    expect(events[0].cityTitles).toEqual(["Indian Wells, California"]);
  });

  it("reads cells joined on one line with '||' (the 2025/2026 page layout)", () => {
    const wt = table(`| rowspan="2" |19 Jan || style="background:#FFFFFF;" |[[Eta Open]]<br/>\n[[Doha]], Qatar<br/>\nATP 250<br/>\nHard –  – 32S || || ||`);
    const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events.map((e) => [e.displayName, iso(e.startDate)])).toEqual([["Eta Open", "2027-01-19"]]);
    expect(issues).toEqual([]);
  });

  it("never reuses the previous week when a week cell cannot be read", () => {
    const wt = table(
      `| rowspan="1" |4 Jan\n${event("Alpha Open", "ATP 250")}\n|-\n| rowspan="1" |Jan 11 (TBC)\n${event("Beta Open", "ATP 250")}`,
    );
    const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events.map((e) => e.displayName)).toEqual(["Alpha Open"]);
    expect(issues.some((i) => i.kind === "unparsed-row" && i.text.includes("Week cell not understood"))).toBe(true);
    expect(issues.some((i) => i.kind === "no-date" && i.text === "Beta Open")).toBe(true);
  });

  describe("a week cell that is not a plain date never lets the previous week's date stand", () => {
    const rows = (weekCell: string) =>
      table(`| |4 Jan\n${event("Alpha Open", "ATP 250")}\n|-\n| ${weekCell}\n${event("Beta Open", "ATP 250")}`);
    for (const cell of ["TBD", "8–14", "{{dts|2027|1|11}}"]) {
      it(`flags "${cell}" instead of importing the event at the earlier date`, () => {
        const { events, issues } = parseCalendarPage(rows(cell), ATP_PAGE, 2027);
        expect(events.map((e) => e.displayName)).toEqual(["Alpha Open"]);
        expect(issues.some((i) => i.kind === "unparsed-row" && i.text.includes("was not understood"))).toBe(true);
      });
    }

    it("reads a date wrapped in a display template ({{nowrap|...}})", () => {
      const { events } = parseCalendarPage(rows("{{nowrap|11 Jan}}"), ATP_PAGE, 2027);
      expect(events.map((e) => iso(e.startDate))).toEqual(["2027-01-04", "2027-01-11"]);
    });

    it("keeps a location that sits inside {{nowrap|...}}", () => {
      const wt = table(`| |4 Jan\n| [[Zed Open]]<br/>\n{{nowrap|[[Winston-Salem, North Carolina|Winston-Salem]], United States}}<br/>\nATP 250<br/>\nHard –  – 48S`);
      const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
      expect(issues).toEqual([]);
      expect([events[0].city, events[0].countryName]).toEqual(["Winston-Salem", "United States"]);
    });

    it("does not mistake a short multi-line event cell for an unreadable week", () => {
      const wt = table(`| |4 Jan\n${event("Alpha Open", "ATP 250")}\n|-\n| [[Mar Open]]<br/>\nNice, France<br/>\nATP 250`);
      const { issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
      expect(issues.some((i) => i.text.includes("Week cell not understood"))).toBe(false);
    });

    it("reads a linked date as a date", () => {
      const { events, issues } = parseCalendarPage(rows("[[11 January|11 Jan]]"), ATP_PAGE, 2027);
      expect(events.map((e) => [e.displayName, iso(e.startDate)])).toEqual([
        ["Alpha Open", "2027-01-04"],
        ["Beta Open", "2027-01-11"],
      ]);
      expect(issues).toEqual([]);
    });

    it("rejects an impossible date such as 31 Feb", () => {
      const wt = `== Schedule ==\n=== February ===\n{|\n|-\n| |31 Feb\n${event("Gamma Open", "ATP 250")}\n|}\n== See also ==`;
      const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
      expect(events).toHaveLength(0);
      expect(issues.length).toBeGreaterThan(0);
    });
  });

  it("accepts 'ATP 1000' as well as 'ATP Masters 1000'", () => {
    const wt = table(`| |4 Jan\n${event("Masters One", "ATP 1000")}`);
    expect(parseCalendarPage(wt, ATP_PAGE, 2027).events[0].tier).toBe("ATP_1000");
  });

  it("flags a heading that is not a plain month instead of dropping its table", () => {
    const wt = `== Schedule ==\n=== April–May ===\n{| class="wikitable"\n|-\n| |4 Apr\n${event("Theta Open", "ATP 250")}\n|}\n== See also ==`;
    const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events).toHaveLength(0);
    expect(issues[0].text).toContain('Unrecognised schedule heading "April–May"');
  });

  it("treats a 'Team events' section as out of scope without blocking", () => {
    const wt = `== Schedule ==\n=== Team events ===\n{|\n|-\n|Apr 5\n| [[BJK Cup]]\n|}\n== See also ==`;
    const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events).toHaveLength(0);
    expect(issues).toEqual([{ kind: "team-event", tour: "ATP", text: 'Section "Team events" (not imported)' }]);
  });

  it("reads every table in a month section", () => {
    const wt = `== Schedule ==\n=== January ===\n{|\n|-\n| |4 Jan\n${event("One Open", "ATP 250")}\n|}\n{|\n|-\n| |11 Jan\n${event("Two Open", "ATP 250")}\n|}\n== See also ==`;
    const { events } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events.map((e) => e.displayName)).toEqual(["One Open", "Two Open"]);
  });

  it("flags the first cell of a new week when it is not a recognisable event", () => {
    const wt = table(`| |4 Jan\n| [[Mystery]]<br/>\nSomewhere, Nowhere`);
    const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events).toHaveLength(0);
    expect(issues.some((i) => i.text.includes("Event not recognised"))).toBe(true);
  });

  it("never lets malformed cell markup become part of an event name", () => {
    // The closing quote of the style attribute is missing, as on some real pages.
    const wt = table(
      `| rowspan="2" |4 Jan\n| rowspan="2" style="background:#D4F1C5; |[[Alpha Open]]<br/>\n[[Doha]], Qatar<br/>\nATP 250<br/>\nHard –  – 32S`,
    );
    const { events } = parseCalendarPage(wt, ATP_PAGE, 2027);
    for (const e of events) expect(e.displayName).not.toMatch(/rowspan|style|[|]|=/);
  });

  it("blocks an event whose name still contains table markup, instead of importing it", () => {
    const wt = table(
      `| |4 Jan\n| plain text with style=oops<br/>\n[[Doha]], Qatar<br/>\nATP 250<br/>\nHard –  – 32S`,
    );
    const { events, issues } = parseCalendarPage(wt, ATP_PAGE, 2027);
    expect(events).toHaveLength(0);
    expect(issues.some((i) => i.kind === "unparsed-row" && i.text.includes("Table markup"))).toBe(true);
  });

  it("parses hostile attribute-like text quickly (no regex backtracking)", () => {
    const evil = "a=b ".repeat(20000) + "#";
    const evilQuotes = 'a="b '.repeat(20000);
    const wt = table(`| rowspan="1" |4 Jan\n${event("Alpha Open", "ATP 250")}\n|-\n| ${evil}|text`);
    const t0 = Date.now();
    parseCalendarPage(wt, ATP_PAGE, 2027);
    parseCalendarPage(table(`| rowspan="1" |4 Jan\n${event("Alpha Open", "ATP 250")}\n|-\n| ${evilQuotes}|text`), ATP_PAGE, 2027);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("reports a page with no Schedule section", () => {
    const { events, issues } = parseCalendarPage("Nothing here", ATP_PAGE, 2027);
    expect(events).toHaveLength(0);
    expect(issues[0].kind).toBe("unparsed-row");
  });
});
