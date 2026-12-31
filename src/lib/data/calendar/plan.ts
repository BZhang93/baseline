// Turns parsed calendar rows into the app's TournamentInput records (BRA-250):
// unique names, cities and countries in the app's spelling, coordinates, and a
// draw size. Everything it had to fill in or could not resolve is recorded so the
// dry-run report shows it; nothing is silently invented.
import { Tour } from "../../../generated/prisma/client";
import type { CategoryInput, TournamentInput } from "../types";
import { canonicalCity, canonicalCountry, type GeoLookup } from "./geo";
import { normalizeKey, shortDate } from "./text";
import type { CalendarIssue, RawEvent } from "./wikitext";

export type GeoSource = "database" | "wikipedia" | "missing";
export type DrawSource = "page" | "stored" | "prior-year" | "tier-default";

export interface PlannedEvent {
  input: TournamentInput;
  articleTitle: string | null;
  cityTitles: string[];
  geoSource: GeoSource;
  drawSource: DrawSource;
  /// The name exactly as the page shows it, before any (ATP)/(Aug 3) suffix.
  pageName: string;
}

export interface PlanContext {
  season: number;
  geo: GeoLookup;
  /// Draw sizes of last season's events, keyed by normalized name.
  priorDrawSizes: Map<string, number>;
  /// Draw sizes already stored for this season, keyed by normalized name. A stored
  /// value is kept over a fallback so a re-run never overwrites it.
  existingDrawSizes?: Map<string, number>;
}

// Used only when neither the page nor last season gives a draw size. These are
// typical sizes, flagged "tier-default" in the report for a person to review.
const TIER_DEFAULT_DRAW: Record<string, number> = {
  GRAND_SLAM: 128,
  ATP_1000: 96,
  WTA_1000: 96,
  ATP_500: 32,
  WTA_500: 28,
  ATP_250: 28,
  WTA_250: 32,
};

const TOUR_ENUM: Record<string, Tour> = { ATP: Tour.ATP, WTA: Tour.WTA };

export function planTournaments(
  raw: RawEvent[],
  ctx: PlanContext,
): { planned: PlannedEvent[]; issues: CalendarIssue[] } {
  const issues: CalendarIssue[] = [];

  // 1. Names. The loader keys events by name + season, so two events can never
  //    share a name. An event on both tours gets the app's "(ATP)" / "(WTA)"
  //    suffix; repeat events at one venue get the start date, "(Aug 3)".
  const toursByName = new Map<string, Set<string>>();
  for (const e of raw) {
    const k = normalizeKey(e.displayName);
    toursByName.set(k, (toursByName.get(k) ?? new Set()).add(e.tour));
  }
  const named = raw.map((e) => ({
    e,
    name:
      (toursByName.get(normalizeKey(e.displayName))?.size ?? 0) > 1
        ? `${e.displayName} (${e.tour})`
        : e.displayName,
  }));
  const countByName = new Map<string, number>();
  for (const n of named) countByName.set(normalizeKey(n.name), (countByName.get(normalizeKey(n.name)) ?? 0) + 1);
  for (const n of named) {
    if ((countByName.get(normalizeKey(n.name)) ?? 0) > 1) n.name = `${n.name} (${shortDate(n.e.startDate)})`;
  }

  // 2. Build inputs; a name that is still a duplicate is a blocking issue.
  const seen = new Set<string>();
  const planned: PlannedEvent[] = [];
  for (const { e, name } of named) {
    const key = normalizeKey(name);
    // The loader and validator require the start date to fall in the season; an
    // event listed in the last days of the previous year is reported, not imported.
    if (e.startDate.getUTCFullYear() !== ctx.season) {
      issues.push({
        kind: "out-of-season",
        tour: e.tour,
        text: `${name} starts ${e.startDate.toISOString().slice(0, 10)}, outside ${ctx.season}; not imported`,
      });
      continue;
    }
    if (seen.has(key)) {
      issues.push({ kind: "duplicate", tour: e.tour, text: `Duplicate event name after disambiguation: ${name}` });
      continue;
    }
    seen.add(key);

    const city = canonicalCity(e.city);
    const country = canonicalCountry(e.countryName);
    const geo = ctx.geo.find(city, country);
    const countryCode = geo?.countryCode ?? ctx.geo.countryCode(country) ?? undefined;
    if (!countryCode) {
      issues.push({ kind: "no-country-code", tour: e.tour, text: `${name}: no country code for "${country}"` });
    }

    let drawSize = e.drawSize;
    let drawSource: DrawSource = "page";
    if (drawSize == null) {
      const stored = ctx.existingDrawSizes?.get(key);
      const prior = ctx.priorDrawSizes.get(key) ?? ctx.priorDrawSizes.get(normalizeKey(e.displayName));
      if (stored != null) {
        drawSize = stored;
        drawSource = "stored";
      } else if (prior != null) {
        drawSize = prior;
        drawSource = "prior-year";
      } else {
        drawSize = TIER_DEFAULT_DRAW[e.tier] ?? 32;
        drawSource = "tier-default";
      }
    }

    planned.push({
      input: {
        name,
        tour: TOUR_ENUM[e.tour],
        tier: e.tier,
        edition: ctx.season,
        city,
        country,
        countryCode,
        lat: geo?.lat,
        long: geo?.long,
        surface: e.surface,
        startDate: e.startDate,
        endDate: e.endDate,
        drawSize,
      },
      articleTitle: e.articleTitle,
      cityTitles: e.cityTitles,
      geoSource: geo ? "database" : "missing",
      drawSource,
      pageName: e.displayName,
    });
  }
  return { planned, issues };
}

// Carries the points / prize tables forward to the new season. If the season
// already has a table in the database it is passed through unchanged (so a
// re-run writes nothing new); otherwise last season's table is copied and
// labeled as an estimate. A tier with neither is a blocking issue.
export function buildCategories(
  used: { tour: Tour; tier: string }[],
  season: number,
  existing: Pick<
    CategoryInput,
    "tour" | "tier" | "season" | "pointsByRound" | "prizeMoneyByRound" | "currency" | "source"
  >[],
): { categories: CategoryInput[]; carriedForward: string[]; issues: CalendarIssue[] } {
  const byKey = new Map(existing.map((c) => [`${c.tour}:${c.tier}:${c.season}`, c]));
  const categories: CategoryInput[] = [];
  const carriedForward: string[] = [];
  const issues: CalendarIssue[] = [];
  const done = new Set<string>();
  for (const { tour, tier } of used) {
    const k = `${tour}:${tier}`;
    if (done.has(k)) continue;
    done.add(k);
    const current = byKey.get(`${tour}:${tier}:${season}`);
    if (current) {
      categories.push({ ...current, season });
      continue;
    }
    const prior = byKey.get(`${tour}:${tier}:${season - 1}`);
    if (!prior) {
      issues.push({ kind: "no-category", tour, text: `No ${season - 1} points/prize table to carry forward for ${tier}` });
      continue;
    }
    categories.push({
      tour,
      tier,
      season,
      pointsByRound: prior.pointsByRound,
      prizeMoneyByRound: prior.prizeMoneyByRound,
      currency: prior.currency,
      source: `carried-forward-${season - 1} (estimate)`,
    });
    carriedForward.push(`${tour} ${tier}`);
  }
  return { categories, carriedForward, issues };
}
