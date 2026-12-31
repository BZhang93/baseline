// Compares a planned calendar import with what is already in the database and
// renders the dry-run report (BRA-250). The report is what a person reads before
// approving a write, so it lists every event added or changed, everything it could
// not parse, and every value it had to fill in.
import type { TournamentInput } from "../types";
import type { CalendarIssue } from "./wikitext";
import type { PlannedEvent } from "./plan";
import { normalizeKey } from "./text";

export interface ExistingEvent {
  id: string;
  name: string;
  tour: string;
  tier: string;
  city: string;
  country: string;
  countryCode: string | null;
  lat: number | null;
  long: number | null;
  surface: string;
  startDate: Date;
  endDate: Date;
  drawSize: number;
  entryDeadline: Date | null;
  /// How many saved schedules include this event.
  scheduleCount: number;
}

export interface FieldChange {
  field: string;
  from: string;
  to: string;
}

export interface CalendarDiff {
  added: PlannedEvent[];
  changed: { planned: PlannedEvent; existing: ExistingEvent; changes: FieldChange[] }[];
  unchanged: PlannedEvent[];
  /// In the database for this season and tour but not on the page. Never deleted.
  missingFromSource: ExistingEvent[];
  /// An added and a missing event that share a city and start date.
  possibleRenames: { from: ExistingEvent; to: PlannedEvent }[];
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

function compare(planned: TournamentInput, existing: ExistingEvent): FieldChange[] {
  const out: FieldChange[] = [];
  const add = (field: string, from: unknown, to: unknown) => {
    if (String(from) !== String(to)) out.push({ field, from: String(from), to: String(to) });
  };
  add("tour", existing.tour, planned.tour);
  add("tier", existing.tier, planned.tier);
  add("city", existing.city, planned.city);
  add("country", existing.country, planned.country);
  add("surface", existing.surface, planned.surface);
  add("startDate", iso(existing.startDate), iso(planned.startDate));
  add("endDate", iso(existing.endDate), iso(planned.endDate));
  add("drawSize", existing.drawSize, planned.drawSize);
  return out;
}

export function diffCalendar(
  planned: PlannedEvent[],
  existing: ExistingEvent[],
  tours: string[],
): CalendarDiff {
  const byName = new Map(existing.map((e) => [normalizeKey(e.name), e]));
  const matched = new Set<string>();
  const diff: CalendarDiff = { added: [], changed: [], unchanged: [], missingFromSource: [], possibleRenames: [] };

  for (const p of planned) {
    const key = normalizeKey(p.input.name);
    const ex = byName.get(key);
    if (!ex) {
      diff.added.push(p);
      continue;
    }
    matched.add(key);
    const changes = compare(p.input, ex);
    if (changes.length > 0) diff.changed.push({ planned: p, existing: ex, changes });
    else diff.unchanged.push(p);
  }
  diff.missingFromSource = existing.filter(
    (e) => tours.includes(e.tour) && !matched.has(normalizeKey(e.name)),
  );
  for (const gone of diff.missingFromSource) {
    const to = diff.added.find(
      (a) => normalizeKey(a.input.city) === normalizeKey(gone.city) && iso(a.input.startDate) === iso(gone.startDate),
    );
    if (to) diff.possibleRenames.push({ from: gone, to });
  }
  return diff;
}

// What the loader should receive for a changed event: the source's values, but a
// value the source leaves blank never erases one we already have.
export function mergeForWrite(p: PlannedEvent, existing: ExistingEvent | null): TournamentInput {
  const i = p.input;
  if (!existing) return i;
  return {
    ...i,
    countryCode: i.countryCode ?? existing.countryCode ?? undefined,
    lat: i.lat ?? existing.lat ?? undefined,
    long: i.long ?? existing.long ?? undefined,
    entryDeadline: i.entryDeadline ?? existing.entryDeadline ?? undefined,
  };
}

export interface CalendarReport {
  season: number;
  tours: string[];
  revisions: { title: string; revid: number }[];
  diff: CalendarDiff;
  issues: CalendarIssue[];
  carriedForwardCategories: string[];
  coverage: Record<string, number[]>; // tour -> events per month (index 0 = Jan)
  assumptions: { drawPrior: PlannedEvent[]; drawDefault: PlannedEvent[]; geoWikipedia: PlannedEvent[]; geoMissing: PlannedEvent[] };
  /// Reasons a write must not happen. Empty means a write is allowed.
  blocking: string[];
  /// Per-tour page event counts, for the sanity check.
  pageCounts: Record<string, number>;
}

export function buildBlocking(args: {
  issues: CalendarIssue[];
  pageCounts: Record<string, number>;
  minEvents: Record<string, number>;
  existingCounts: Record<string, number>;
}): string[] {
  const out: string[] = [];
  for (const i of args.issues) {
    if (i.kind === "duplicate" || i.kind === "no-category" || i.kind === "page-error") {
      out.push(`${i.tour}: ${i.text}`);
    }
  }
  for (const [tour, n] of Object.entries(args.pageCounts)) {
    const min = args.minEvents[tour] ?? 0;
    if (n < min) out.push(`${tour}: only ${n} events parsed (expected at least ${min}); the page may have changed`);
    const had = args.existingCounts[tour] ?? 0;
    if (had > 0 && n < had * 0.7) out.push(`${tour}: ${n} events on the page vs ${had} already imported (a drop of more than 30%)`);
  }
  return out;
}

export function coverageByMonth(planned: PlannedEvent[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const p of planned) {
    const t = p.input.tour;
    out[t] ??= Array(12).fill(0);
    out[t][p.input.startDate.getUTCMonth()]++;
  }
  return out;
}

const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatReport(r: CalendarReport, mode: "dry-run" | "write"): string {
  const L: string[] = [];
  const d = r.diff;
  L.push(`Calendar import ${mode === "dry-run" ? "DRY RUN (nothing written)" : "WRITE"}: season ${r.season}, tours ${r.tours.join(", ")}`);
  L.push(`Source: Wikipedia (text available under CC BY-SA 4.0): ${r.revisions.map((v) => `${v.title} rev ${v.revid}`).join("; ")}`);
  L.push("");
  L.push(
    `Summary: ${d.added.length} to add, ${d.changed.length} to change, ${d.unchanged.length} unchanged, ` +
      `${d.missingFromSource.length} in the database but not on the page (never deleted), ${r.issues.length} flagged.`,
  );
  if (r.blocking.length > 0) {
    L.push("");
    L.push("BLOCKING (a write is refused until these are resolved):");
    for (const b of r.blocking) L.push(`  - ${b}`);
  }

  L.push("");
  L.push("Coverage (events starting per month):");
  L.push(`  ${"".padEnd(5)}${MONTH.map((m) => m.padStart(4)).join("")}`);
  for (const [tour, months] of Object.entries(r.coverage)) {
    L.push(`  ${tour.padEnd(5)}${months.map((n) => String(n).padStart(4)).join("")}   total ${months.reduce((a, b) => a + b, 0)}`);
  }

  const evLine = (p: PlannedEvent) =>
    `  ${iso(p.input.startDate)}..${iso(p.input.endDate)}  ${p.input.tour} ${p.input.tier.padEnd(11)} ${p.input.name} | ${p.input.city}, ${p.input.country} | ${p.input.surface} | draw ${p.input.drawSize}`;
  if (d.added.length) {
    L.push("");
    L.push(`TO ADD (${d.added.length}):`);
    for (const p of d.added) L.push(evLine(p));
  }
  if (d.changed.length) {
    L.push("");
    L.push(`TO CHANGE (${d.changed.length}):`);
    for (const c of d.changed) {
      L.push(`  ${c.planned.input.name}${c.existing.scheduleCount ? `  [in ${c.existing.scheduleCount} saved schedule(s)]` : ""}`);
      for (const ch of c.changes) L.push(`      ${ch.field}: ${ch.from} -> ${ch.to}`);
    }
  }
  if (d.missingFromSource.length) {
    L.push("");
    L.push("IN THE DATABASE BUT NOT ON THE PAGE (report only, never deleted):");
    for (const e of d.missingFromSource) {
      L.push(`  ${e.name} (${e.tour} ${e.tier}, ${iso(e.startDate)})${e.scheduleCount ? `  [in ${e.scheduleCount} saved schedule(s)]` : ""}`);
    }
  }
  if (d.possibleRenames.length) {
    L.push("");
    L.push("POSSIBLE RENAMES (same city and start date):");
    for (const x of d.possibleRenames) L.push(`  ${x.from.name}  ->  ${x.to.input.name}`);
  }

  L.push("");
  L.push(`FLAGGED, not imported or needs a look (${r.issues.length}):`);
  if (r.issues.length === 0) L.push("  none");
  for (const i of r.issues) L.push(`  [${i.kind}] ${i.tour}: ${i.text}`);

  const a = r.assumptions;
  L.push("");
  L.push("FILLED IN, please review:");
  L.push(`  Draw size from last season's event (${a.drawPrior.length}): ${a.drawPrior.map((p) => `${p.pageName} ${p.input.drawSize}`).join(", ") || "none"}`);
  L.push(`  Draw size assumed from the tier, page left it blank (${a.drawDefault.length}):`);
  for (const p of a.drawDefault) L.push(`    ${p.input.tour} ${p.input.tier} ${p.input.name}: ${p.input.drawSize}`);
  const cities = new Map(a.geoWikipedia.map((p) => [`${p.input.city}, ${p.input.country}`, p]));
  L.push(`  Coordinates looked up from Wikipedia, city not yet in the database (${cities.size} cities):`);
  for (const [label, p] of cities) L.push(`    ${label}: ${p.input.lat?.toFixed(4)}, ${p.input.long?.toFixed(4)}`);
  L.push(`  No coordinates found (${a.geoMissing.length}): ${a.geoMissing.map((p) => `${p.input.city}, ${p.input.country}`).join("; ") || "none"}`);
  L.push(`  Points/prize tables carried forward from last season, an estimate (${r.carriedForwardCategories.length}): ${r.carriedForwardCategories.join(", ") || "none"}`);
  L.push("");
  L.push("Not imported by design: entry lists, cutoffs, rankings, team events, season finals. Cutoffs use the estimator's tier-typical fallback until real data exists.");
  return L.join("\n");
}
