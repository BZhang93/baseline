// Orchestrates one calendar import (BRA-250): fetch the pages, parse, plan,
// compare with the database, and prepare exactly what a write would send to the
// loader. All outside access (network, database) is injected so the whole flow is
// testable offline. Nothing here writes.
import type { Tour } from "../../../generated/prisma/client";
import type { CategoryInput, DataSource, TournamentInput } from "../types";
import { CALENDAR_PAGES } from "./pages";
import { fetchWikitext, type FetchFn, type PageSnapshot } from "./fetch";
import { fillMissingGeo } from "./geocode";
import { makeGeoLookup, type GeoRow } from "./geo";
import { buildCategories, planTournaments, type PlannedEvent } from "./plan";
import {
  buildBlocking,
  coverageByMonth,
  diffCalendar,
  mergeForWrite,
  type CalendarReport,
  type ExistingEvent,
} from "./report";
import { normalizeKey } from "./text";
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
}

export interface CalendarPlan {
  report: CalendarReport;
  /// Exactly what a write would send to the loader.
  writes: { tournaments: TournamentInput[]; categories: CategoryInput[] };
}

export async function planCalendarImport(
  opts: { season: number; tours: string[]; /** Test hook: override each tour's minimum event count. */ minEvents?: Record<string, number> },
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
    try {
      const snap = await fetchWikitext(config.page(opts.season), deps.fetchFn);
      await deps.saveSnapshot?.(snap);
      revisions.push({ title: snap.title, revid: snap.revid });
      const parsed = parseCalendarPage(snap.wikitext, config, opts.season);
      raw.push(...parsed.events);
      issues.push(...parsed.issues);
      pageCounts[config.tour] = parsed.events.length;
    } catch (err) {
      issues.push({ kind: "page-error", tour: config.tour, text: err instanceof Error ? err.message : String(err) });
    }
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
  planned = await fillMissingGeo(planned, deps.fetchFn);

  const existingCounts: Record<string, number> = {};
  for (const e of existing) existingCounts[e.tour] = (existingCounts[e.tour] ?? 0) + 1;

  const diff = diffCalendar(planned, existing, wanted);
  const cats = buildCategories(
    planned.map((p) => ({ tour: p.input.tour, tier: p.input.tier })),
    opts.season,
    categoryRows.map((c) => ({ ...c, source: c.source ?? undefined })),
  );
  issues.push(...cats.issues);

  const reportIssues = issues.filter((i) => wanted.includes(i.tour) || i.kind === "page-error");
  const blocking: string[] = buildBlocking({
    issues: reportIssues,
    pageCounts: Object.fromEntries(Object.entries(pageCounts).filter(([t]) => wanted.includes(t))),
    minEvents: { ...minEvents, ...opts.minEvents },
    existingCounts,
  });
  if (issues.some((i) => i.kind === "page-error")) {
    blocking.push("A page failed to load, so shared event names may be labeled differently and the comparison above is not reliable");
  }

  // What a write sends: new events and changed ones (blank source values never
  // erase stored ones), plus the points/prize tables for the tiers they use.
  const existingByName = new Map(existing.map((e) => [normalizeKey(e.name), e]));
  const toWrite = [...diff.added, ...diff.changed.map((c) => c.planned)];
  const tournaments = toWrite.map((p) => mergeForWrite(p, existingByName.get(normalizeKey(p.input.name)) ?? null));
  const usedTiers = new Set(toWrite.map((p) => `${p.input.tour}:${p.input.tier}`));
  const categories = cats.categories.filter((c) => usedTiers.has(`${c.tour}:${c.tier}`));

  const report: CalendarReport = {
    season: opts.season,
    tours: wanted,
    revisions,
    diff,
    issues: reportIssues,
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
