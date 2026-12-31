// Orchestrates one calendar import (BRA-250): fetch the pages, parse, plan,
// compare with the database, and prepare exactly what a write would send to the
// loader. All outside access (network, database) is injected so the whole flow is
// testable offline. Nothing here writes.
import type { Tour } from "../../../generated/prisma/client";
import type { CategoryInput, DataSource, TournamentInput } from "../types";
import { CALENDAR_PAGES } from "./pages";
import { fetchWikitext, type FetchFn, type PageSnapshot } from "./fetch";
import { fillMissingGeo, type Coords } from "./geocode";
import { makeGeoLookup, type GeoRow } from "./geo";
import { buildCategories, planTournaments, type PlannedEvent } from "./plan";
import {
  buildBlocking,
  coverageByMonth,
  diffCalendar,
  findOddStarts,
  findOverlaps,
  mergeForWrite,
  type CalendarReport,
  type ExistingEvent,
} from "./report";
import { normalizeKey } from "./text";
import { validateLoadedData } from "../validate";
import { parseCalendarPage, type CalendarIssue, type RawEvent } from "./wikitext";

export interface CategoryRow {
  tour: Tour;
  tier: string;
  season: number;
  pointsByRound: Record<string, number>;
  prizeMoneyByRound: Record<string, number>;
  currency: string;
  source: string | null;
}

export interface CalendarDeps {
  fetchFn: FetchFn;
  db: {
    /// Events already stored for the season (every tour).
    existingEvents(season: number): Promise<ExistingEvent[]>;
    /// Last season's events, for draw sizes.
    priorEvents(season: number): Promise<{ name: string; drawSize: number }[]>;
    geoRows(): Promise<GeoRow[]>;
    categories(): Promise<CategoryRow[]>;
  };
  /// Called with each fetched page so the raw text can be kept.
  saveSnapshot?(snapshot: PageSnapshot): void | Promise<void>;
  /// Coordinate lookups. With `cached` set, no request is made and only these saved
  /// results are used (a write must apply the coordinates a person reviewed). With
  /// `cached` null the lookup is live and `save` receives the results.
  geo?: { cached: Record<string, Coords> | null; save?(results: Record<string, Coords>): void };
}

export interface CalendarPlan {
  report: CalendarReport;
  /// Exactly what a write would send to the loader.
  writes: { tournaments: TournamentInput[]; categories: CategoryInput[] };
}

export async function planCalendarImport(
  opts: {
    season: number;
    tours: string[];
    /** Issue kinds a person has explicitly accepted (see BLOCKING_KINDS). */
    accept?: string[];
    /** Test hook: override each tour's minimum event count. */
    minEvents?: Record<string, number>;
  },
  deps: CalendarDeps,
): Promise<CalendarPlan> {
  const issues: CalendarIssue[] = [];
  const revisions: { title: string; revid: number }[] = [];
  const raw: RawEvent[] = [];
  const pageCounts: Record<string, number> = {};
  const minEvents: Record<string, number> = {};

  // Every supported page is read, even when only one tour is requested, so a name
  // shared by both tours is always disambiguated the same way.
  for (const config of Object.values(CALENDAR_PAGES)) {
    minEvents[config.tour] = config.minEvents;
    let snap: PageSnapshot;
    let parsed: ReturnType<typeof parseCalendarPage>;
    try {
      snap = await fetchWikitext(config.page(opts.season), deps.fetchFn);
      parsed = parseCalendarPage(snap.wikitext, config, opts.season);
    } catch (err) {
      issues.push({ kind: "page-error", tour: config.tour, text: err instanceof Error ? err.message : String(err) });
      continue;
    }
    // Keeping the raw page is what makes a run reproducible. A failure here is a
    // local problem (permissions, disk), not a page that failed to load, so it
    // stops the run with its own message instead of masquerading as a page error.
    try {
      await deps.saveSnapshot?.(snap);
    } catch (err) {
      throw new Error(`Could not save the raw page ${snap.title}: ${err instanceof Error ? err.message : String(err)}`);
    }
    revisions.push({ title: snap.title, revid: snap.revid });
    raw.push(...parsed.events);
    issues.push(...parsed.issues);
    pageCounts[config.tour] = parsed.events.length;
  }

  const [existing, prior, geoRows, categoryRows] = await Promise.all([
    deps.db.existingEvents(opts.season),
    deps.db.priorEvents(opts.season - 1),
    deps.db.geoRows(),
    deps.db.categories(),
  ]);
  const priorDrawSizes = new Map(prior.map((p) => [normalizeKey(p.name), p.drawSize]));

  const wanted = opts.tours.map((t) => t.toUpperCase());
  const existingDrawSizes = new Map(existing.map((e) => [normalizeKey(e.name), e.drawSize]));
  const plan = planTournaments(raw, {
    season: opts.season,
    geo: makeGeoLookup(geoRows),
    priorDrawSizes,
    existingDrawSizes,
  });
  issues.push(...plan.issues);
  let planned: PlannedEvent[] = plan.planned.filter((p) => wanted.includes(p.input.tour));
  const looked: Record<string, Coords> = {};
  planned = await fillMissingGeo(planned, deps.fetchFn, {
    cached: deps.geo?.cached ?? undefined,
    record: looked,
  });
  if (deps.geo?.save && Object.keys(looked).length > 0) deps.geo.save(looked);

  const existingCounts: Record<string, number> = {};
  for (const e of existing) existingCounts[e.tour] = (existingCounts[e.tour] ?? 0) + 1;

  const diff = diffCalendar(planned, existing, wanted);

  // What a write sends: new events and changed ones (blank source values never
  // erase stored ones), plus the points/prize tables for the tiers they use. Only
  // those tiers need a table, so an unchanged event can never block on one.
  const existingByKey = new Map(existing.map((e) => [`${e.tour}|${normalizeKey(e.name)}`, e]));
  const toWrite = [...diff.added, ...diff.changed.map((c) => c.planned)];
  const cats = buildCategories(
    toWrite.map((p) => ({ tour: p.input.tour, tier: p.input.tier })),
    opts.season,
    categoryRows.map((c) => ({ ...c, source: c.source ?? undefined })),
  );
  issues.push(...cats.issues);
  const tournaments = toWrite.map((p) =>
    mergeForWrite(p, existingByKey.get(`${p.input.tour}|${normalizeKey(p.input.name)}`) ?? null),
  );
  const categories = cats.categories;

  // A write must not leave an event without coordinates (travel legs depend on them):
  // a failed lookup at write time would otherwise slip through a reviewed dry run.
  for (const t of tournaments) {
    if (t.lat == null || t.long == null) {
      issues.push({ kind: "no-coordinates", tour: t.tour, text: `${t.name}: no coordinates for ${t.city}, ${t.country}` });
    }
  }

  // The dry run applies the same validator a write uses, so a failure shows up now.
  const validation = validateLoadedData({ categories, tournaments, rankings: [] }, { expectedSeason: opts.season });

  const blocking: string[] = buildBlocking({
    issues,
    pageCounts,
    minEvents: { ...minEvents, ...opts.minEvents },
    existingCounts,
    accept: opts.accept,
    diff,
    validationErrors: validation.errors.map((e) => `${e.entity}: ${e.message}`),
  });
  if (issues.some((i) => i.kind === "page-error")) {
    blocking.push("A page failed to load, so shared event names may be labeled differently and the comparison above is not reliable");
  }

  const report: CalendarReport = {
    season: opts.season,
    tours: wanted,
    revisions,
    diff,
    issues,
    carriedForwardCategories: cats.carriedForward,
    coverage: coverageByMonth(planned),
    assumptions: {
      drawPrior: planned.filter((p) => p.drawSource === "prior-year"),
      drawDefault: planned.filter((p) => p.drawSource === "tier-default"),
      geoWikipedia: planned.filter((p) => p.geoSource === "wikipedia"),
      geoMissing: planned.filter((p) => p.geoSource === "missing"),
    },
    blocking,
    pageCounts,
    overlaps: findOverlaps(planned),
    oddStarts: findOddStarts(planned),
  };
  return { report, writes: { tournaments, categories } };
}

// The write step reuses the existing validate -> promote gate through this source.
export function calendarSource(
  name: string,
  writes: CalendarPlan["writes"],
): DataSource {
  return {
    name,
    categories: async () => writes.categories,
    tournaments: async () => writes.tournaments,
    rankings: async () => [],
  };
}

// "--revisions 2027_ATP_Tour=123,2027_WTA_Tour=456" -> { 2027_ATP_Tour: 123, ... }
export function parseRevisions(arg: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (arg ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^([^=]+)=(\d+)$/.exec(part);
    if (!m) throw new Error(`--revisions: cannot read "${part}" (expected Page_title=revision_id)`);
    out[m[1]] = Number(m[2]);
  }
  return out;
}

// Wikipedia pages are publicly editable, so a write may only apply the exact
// revisions a person reviewed in the dry run. Anything else is refused.
export function checkReviewedRevisions(
  actual: { title: string; revid: number }[],
  reviewed: Record<string, number>,
): string[] {
  const problems: string[] = [];
  for (const a of actual) {
    const want = reviewed[a.title];
    if (want == null) {
      problems.push(`No reviewed revision given for ${a.title} (it is now at revision ${a.revid})`);
    } else if (want !== a.revid) {
      problems.push(
        `${a.title} changed since the dry run you reviewed: reviewed revision ${want}, now ${a.revid}. Re-run the dry run and review it again`,
      );
    }
  }
  return problems;
}
