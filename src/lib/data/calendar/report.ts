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
  /// An added and a missing event on the same tour in the same city within two weeks.
  possibleRenames: { from: ExistingEvent; to: PlannedEvent }[];
  /// A planned name already stored under a different tour (the database key is
  /// name + season, so writing it would overwrite the other tour's event).
  nameConflicts: { planned: PlannedEvent; existing: ExistingEvent }[];
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

function compare(p: PlannedEvent, existing: ExistingEvent): FieldChange[] {
  const planned = p.input;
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
  // Coordinates the source now has but the stored event lacks are a change, so a
  // re-run can repair an earlier write whose lookup failed.
  if ((existing.lat == null || existing.long == null) && planned.lat != null && planned.long != null) {
    out.push({ field: "coordinates", from: "none", to: `${planned.lat.toFixed(4)}, ${planned.long.toFixed(4)}` });
  }
  // A draw size we had to guess (not on the page) never counts as a change.
  if (p.drawSource === "page") add("drawSize", existing.drawSize, planned.drawSize);
  return out;
}

export function diffCalendar(
  planned: PlannedEvent[],
  existing: ExistingEvent[],
  tours: string[],
): CalendarDiff {
  const keyOf = (tour: string, name: string) => `${tour}|${normalizeKey(name)}`;
  const byKey = new Map(existing.map((e) => [keyOf(e.tour, e.name), e]));
  const byName = new Map(existing.map((e) => [normalizeKey(e.name), e]));
  const matched = new Set<string>();
  const diff: CalendarDiff = {
    added: [],
    changed: [],
    unchanged: [],
    missingFromSource: [],
    possibleRenames: [],
    nameConflicts: [],
  };

  for (const p of planned) {
    const key = keyOf(p.input.tour, p.input.name);
    const ex = byKey.get(key);
    if (!ex) {
      const other = byName.get(normalizeKey(p.input.name));
      if (other) {
        diff.nameConflicts.push({ planned: p, existing: other });
        continue;
      }
      diff.added.push(p);
      continue;
    }
    matched.add(key);
    const changes = compare(p, ex);
    if (changes.length > 0) diff.changed.push({ planned: p, existing: ex, changes });
    else diff.unchanged.push(p);
  }
  diff.missingFromSource = existing.filter(
    (e) => tours.includes(e.tour) && !matched.has(keyOf(e.tour, e.name)),
  );
  const DAY = 86400000;
  for (const gone of diff.missingFromSource) {
    const to = diff.added.find(
      (a) =>
        a.input.tour === gone.tour &&
        normalizeKey(a.input.city) === normalizeKey(gone.city) &&
        Math.abs(a.input.startDate.getTime() - gone.startDate.getTime()) <= 14 * DAY,
    );
    if (to) diff.possibleRenames.push({ from: gone, to });
  }
  return diff;
}

// What the loader should receive for a changed event. The loader upserts on the
// exact name, so a match found by a looser key must write under the STORED name or
// it would create a duplicate. A value the source leaves blank never erases a stored
// one, a guessed draw size never replaces a stored one, and a stored city's
// coordinates are only reused while the city is unchanged.
export function mergeForWrite(p: PlannedEvent, existing: ExistingEvent | null): TournamentInput {
  const i = p.input;
  if (!existing) return i;
  const sameCity = normalizeKey(existing.city) === normalizeKey(i.city);
  return {
    ...i,
    name: existing.name,
    countryCode: i.countryCode ?? (sameCity ? existing.countryCode ?? undefined : undefined),
    lat: i.lat ?? (sameCity ? existing.lat ?? undefined : undefined),
    long: i.long ?? (sameCity ? existing.long ?? undefined : undefined),
    drawSize: p.drawSource === "page" ? i.drawSize : existing.drawSize,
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
  /// Same-tour date overlaps involving a Slam or a 1000, for a person to check.
  overlaps: string[];
  /// Events that do not start on a Monday.
  oddStarts: string[];
}

// Issue kinds that stop a write, because each means an event may be missing or
// wrong. They can be accepted one kind at a time with --accept after a person has
// read them. Team events and season finals are reported but do not block.
export const BLOCKING_KINDS = [
  "duplicate",
  "no-category",
  "page-error",
  "unknown-tier",
  "no-date",
  "no-surface",
  "no-location",
  "unparsed-row",
  // A real event left out, or written without a country code, is worse than a stop.
  "out-of-season",
  "no-country-code",
  // Any possible rename: writing it would leave the old row beside the new one.
  "possible-rename",
  // Travel legs need coordinates; a lookup that failed must not slip into a write.
  "no-coordinates",
] as const;

export function buildBlocking(args: {
  issues: CalendarIssue[];
  pageCounts: Record<string, number>;
  minEvents: Record<string, number>;
  existingCounts: Record<string, number>;
  /// Issue kinds a person has explicitly accepted.
  accept?: string[];
  diff?: CalendarDiff;
  /// Errors from the same validator the write uses.
  validationErrors?: string[];
}): string[] {
  const out: string[] = [];
  const accepted = new Set(args.accept ?? []);
  for (const i of args.issues) {
    if ((BLOCKING_KINDS as readonly string[]).includes(i.kind) && !accepted.has(i.kind)) {
      out.push(`${i.tour} [${i.kind}]: ${i.text}`);
    }
  }
  // Every fetched page is checked, not only the requested tours: a page that loads
  // but parses to nothing would silently change how shared names are labeled.
  for (const [tour, n] of Object.entries(args.pageCounts)) {
    const min = args.minEvents[tour] ?? 0;
    if (n < min) out.push(`${tour}: only ${n} events parsed (expected at least ${min}); the page may have changed`);
    const had = args.existingCounts[tour] ?? 0;
    if (had > 0 && n < had * 0.7) out.push(`${tour}: ${n} events on the page vs ${had} already imported (a drop of more than 30%)`);
  }
  for (const c of args.diff?.nameConflicts ?? []) {
    out.push(
      `"${c.planned.input.name}" is already stored as a ${c.existing.tour} event; names must be unique per season, so it was not matched`,
    );
  }
  for (const rn of args.diff?.possibleRenames ?? []) {
    const inSchedules = rn.from.scheduleCount > 0;
    // An event in a saved schedule can never be accepted away; resolve it by hand.
    if (inSchedules || !accepted.has("possible-rename")) {
      out.push(
        `[possible-rename] "${rn.from.name}"${inSchedules ? ` (in ${rn.from.scheduleCount} saved schedule(s))` : ""} vs "${rn.to.input.name}": ` +
          (inSchedules ? "resolve by hand before writing" : "writing both would leave a duplicate; resolve by hand or accept with --accept possible-rename"),
      );
    }
  }
  for (const e of args.validationErrors ?? []) out.push(`Validation: ${e}`);
  return out;
}

// Events that do not start on a Monday. A few real ones start on a Sunday, but a
// typo in a date shows up here too, so a person should glance at the list.
export function findOddStarts(planned: PlannedEvent[]): string[] {
  return planned
    .filter((p) => p.input.startDate.getUTCDay() !== 1)
    .map((p) => `${p.input.name}: starts ${iso(p.input.startDate)} (${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][p.input.startDate.getUTCDay()]})`);
}

// Pairs of events on the same tour whose dates overlap. A two-week event listed
// beside the next week's event looks like this; the page gives weeks only, so a
// person should check these against the official calendar.
export function findOverlaps(planned: PlannedEvent[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < planned.length; i++) {
    for (let j = i + 1; j < planned.length; j++) {
      const a = planned[i].input;
      const b = planned[j].input;
      if (a.tour !== b.tour) continue;
      if (a.startDate <= b.endDate && b.startDate <= a.endDate) {
        if (a.tier === "GRAND_SLAM" || b.tier === "GRAND_SLAM" || a.tier.endsWith("_1000") || b.tier.endsWith("_1000")) {
          out.push(
            `${a.tour}: ${a.name} (${iso(a.startDate)}..${iso(a.endDate)}) overlaps ${b.name} (${iso(b.startDate)}..${iso(b.endDate)})`,
          );
        }
      }
    }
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

  if (d.nameConflicts.length) {
    L.push("");
    L.push("NAME ALREADY STORED UNDER ANOTHER TOUR (not matched, blocks a write):");
    for (const c of d.nameConflicts) L.push(`  ${c.planned.input.name} (${c.planned.input.tour}) vs stored ${c.existing.name} (${c.existing.tour})`);
  }
  if (r.overlaps.length) {
    L.push("");
    L.push("OVERLAPPING DATES (the page lists weeks only; check against the official calendar):");
    for (const o of r.overlaps) L.push(`  ${o}`);
  }

  if (r.oddStarts.length) {
    L.push("");
    L.push("NOT STARTING ON A MONDAY (usually fine; a typo in a date would show up here):");
    for (const o of r.oddStarts) L.push(`  ${o}`);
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
