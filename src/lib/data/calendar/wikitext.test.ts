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

  it("reports a page with no Schedule section", () => {
    const { events, issues } = parseCalendarPage("Nothing here", ATP_PAGE, 2027);
    expect(events).toHaveLength(0);
    expect(issues[0].kind).toBe("unparsed-row");
  });
});
