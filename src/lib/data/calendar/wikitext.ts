// Parses a Wikipedia season-calendar page (wikitext) into raw events plus a list
// of things it could not parse (BRA-250). It never guesses a date and it reports
// every event-like row it cannot place as a CalendarIssue; only result rows (player
// names) are skipped without a note.
//
// Relative imports only: this module is also run by the ingest script via tsx,
// which does not resolve the "@/..." alias.
import { Surface } from "../../../generated/prisma/client";

export interface PageConfig {
  /// "ATP" | "WTA" today; Challenger / WTA 125 pages plug in with their own config.
  tour: string;
  /// Wikipedia article title for a season, e.g. "2027_ATP_Tour".
  page: (season: number) => string;
  /// Page tier label -> the app's tier string (a TournamentCategory.tier).
  tierMap: Record<string, string>;
  /// Fewer events than this on the page means the page is probably broken.
  minEvents: number;
}

export interface RawEvent {
  tour: string;
  displayName: string;
  /// Wikipedia article the name links to (a stable-ish identifier), if any.
  articleTitle: string | null;
  city: string;
  /// Link targets of the city text, used for geocoding.
  cityTitles: string[];
  countryName: string;
  tierLabel: string;
  tier: string;
  surface: Surface;
  indoor: boolean;
  /// null when the page leaves the draw size blank.
  drawSize: number | null;
  startDate: Date;
  endDate: Date;
}

export type IssueKind =
  | "team-event"
  | "season-finals"
  | "unknown-tier"
  | "no-date"
  | "no-surface"
  | "no-location"
  | "unparsed-row"
  | "duplicate"
  | "no-category"
  | "no-country-code"
  | "out-of-season"
  | "possible-rename"
  | "no-coordinates"
  | "page-error";

export interface CalendarIssue {
  kind: IssueKind;
  tour: string;
  text: string;
}

export interface ParsedPage {
  events: RawEvent[];
  issues: CalendarIssue[];
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

const TEAM_LABEL = /^(davis cup|united cup|laver cup|billie jean king cup|bjk cup|hopman cup|atp cup)/i;
const FINALS_LABEL = /finals?\b/i;
const SURFACE_LINE = /^(hard|clay|grass|carpet)\b/i;
// Wikitable markup that must never end up inside an event name or location.
const MARKUP_IN_TEXT = /[|]|=\s*["']|\browspan\b|\bcolspan\b|\bstyle\s*=/i;

// Removes markup that confuses cell splitting: comments, references (whose
// citations contain "|"), footnote and result-link templates.
export function stripNoise(wikitext: string): string {
  let s = wikitext.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<ref\b[^>]*\/>/gi, "");
  s = s.replace(/<ref\b[^>]*>[\s\S]*?<\/ref>/gi, "");
  // Display-only wrappers hold real content ({{nowrap|[[Winston-Salem]], United States}}):
  // keep what is inside instead of dropping it with the other templates.
  let unwrapped: string;
  do {
    unwrapped = s;
    s = s.replace(/\{\{\s*(?:nowrap|nobr|small)\s*\|([^{}]*)\}\}/gi, "$1");
  } while (s !== unwrapped);
  // Innermost templates first, repeated, so nested {{efn|{{cite|...}}}} goes too.
  let prev: string;
  do {
    prev = s;
    s = s.replace(/\{\{[^{}]*\}\}/g, "");
  } while (s !== prev);
  return s.replace(/&nbsp;/g, " ");
}

// "[[Target|Display]]" -> "Display"; "[[Display]]" -> "Display".
export function stripLinks(s: string): string {
  return s.replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_m, target, display) => display ?? target);
}

function linkTargets(s: string): string[] {
  return [...s.matchAll(/\[\[([^\]|#]*)(?:[|#][^\]]*)?\]\]/g)].map((m) => m[1].trim());
}

// Splits "[[City, State|City]], Country" at the last comma outside [[ ]].
function splitCityCountry(raw: string): { city: string; country: string } | null {
  let depth = 0;
  let last = -1;
  for (let i = 0; i < raw.length; i++) {
    if (raw.startsWith("[[", i)) {
      depth++;
      i++;
    } else if (raw.startsWith("]]", i)) {
      depth = Math.max(0, depth - 1);
      i++;
    } else if (raw[i] === "," && depth === 0) {
      last = i;
    }
  }
  return last < 0 ? null : { city: raw.slice(0, last), country: raw.slice(last + 1) };
}

function clean(s: string): string {
  return stripLinks(s).replace(/'''?/g, "").replace(/\s+/g, " ").trim();
}

// True when the text is only HTML-style attributes (rowspan="2" style="..."), or
// empty. A token loop, not one big regex, so hostile text cannot cause backtracking.
function isAttrList(s: string): boolean {
  const text = s.trimEnd();
  if (text.trim() === "") return true;
  // A quoted value must close before whitespace or the end. An unclosed quote with
  // no spaces in it is still taken as one value (the \S+ branch); one with spaces is
  // not an attribute, so malformed markup is never silently read as part of a name.
  const token = /\s*[\w-]+\s*=\s*(?:"[^"]*"(?=\s|$)|'[^']*'(?=\s|$)|\S+)/y;
  let at = 0;
  while (at < text.length) {
    token.lastIndex = at;
    if (!token.exec(text)) return false;
    at = token.lastIndex;
  }
  return true;
}

// Splits "attrs | content" at the first pipe that is outside [[ ]].
function splitAttrs(raw: string): string {
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw.startsWith("[[", i)) {
      depth++;
      i++;
    } else if (raw.startsWith("]]", i)) {
      depth = Math.max(0, depth - 1);
      i++;
    } else if (raw[i] === "|" && depth === 0) {
      const before = raw.slice(0, i);
      if (isAttrList(before)) return raw.slice(i + 1);
      return raw;
    }
  }
  return raw;
}

// Splits "a || b || c" at the double pipes outside [[ ]] (the 2025/2026 pages put a
// row's cells on one line this way).
function splitInline(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw.startsWith("[[", i)) {
      depth++;
      i++;
    } else if (raw.startsWith("]]", i)) {
      depth = Math.max(0, depth - 1);
      i++;
    } else if (depth === 0 && raw.startsWith("||", i)) {
      out.push(raw.slice(from, i));
      from = i + 2;
      i++;
    }
  }
  out.push(raw.slice(from));
  return out;
}

function cellsOf(rowChunk: string): string[] {
  const cells: string[] = [];
  for (const line of rowChunk.split("\n")) {
    if (line.startsWith("{|") || line.startsWith("!") || line.startsWith("|+")) continue;
    if (line.startsWith("|") && !line.startsWith("|-") && !line.startsWith("|}")) {
      for (const part of splitInline(line.slice(1))) cells.push(splitAttrs(part).trim());
    } else if (cells.length > 0 && !line.startsWith("|-") && !line.startsWith("|}")) {
      cells[cells.length - 1] += "\n" + line;
    }
  }
  return cells;
}

// Short plain text that has a day number and a month name: it is meant to be a
// week date, so failing to read it must be reported, never skipped.
function looksLikeDateText(content: string): boolean {
  const t = content.trim();
  return (
    t.length > 0 &&
    t.length <= 40 &&
    !t.includes("[[") &&
    !/<br/i.test(t) &&
    /\d/.test(t) &&
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(t)
  );
}

function monthIndex(token: string): number {
  return MONTHS.indexOf(token.slice(0, 3).toLowerCase());
}

// "4 Jan" (ATP) or "Jan 4" (WTA) -> { month: 0-11, day }.
function parseWeekLine(line: string): { month: number; day: number } | null {
  const a = /^(\d{1,2})\s+([A-Za-z]{3,9})$/.exec(line.trim());
  const b = /^([A-Za-z]{3,9})\s+(\d{1,2})$/.exec(line.trim());
  const [dayStr, monStr] = a ? [a[1], a[2]] : b ? [b[2], b[1]] : [null, null];
  if (dayStr == null || monStr == null) return null;
  const month = monthIndex(monStr);
  const day = Number(dayStr);
  return month >= 0 && day >= 1 && day <= 31 ? { month, day } : null;
}

function parseWeekCell(content: string, season: number): { month: number; day: number }[] | null {
  const dates = content
    .replace(/<br\s*\/?>/gi, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map(parseWeekLine);
  if (dates.length === 0 || dates.some((d) => d == null)) return null;
  // Reject impossible dates (31 Feb): the day must survive a round trip.
  for (const d of dates as { month: number; day: number }[]) {
    const t = new Date(Date.UTC(season, d.month, d.day));
    if (t.getUTCMonth() !== d.month || t.getUTCDate() !== d.day) return null;
  }
  return dates as { month: number; day: number }[];
}

function eventLines(content: string): string[] {
  return content
    .split(/<br\s*\/?>|\n/i)
    .map((l) => l.trim())
    .filter(Boolean);
}

function looksLikeEventCell(lines: string[]): boolean {
  return lines.some((l) => {
    const t = clean(l);
    return (
      SURFACE_LINE.test(t) ||
      /^(grand slam|atp|wta|itf|challenger|davis cup|united cup|laver cup|billie jean king cup)\b/i.test(t) ||
      TEAM_LABEL.test(t)
    );
  });
}

function utcDate(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month, day));
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86400000);
}

function surfaceOf(token: string): Surface {
  switch (token.toLowerCase()) {
    case "hard":
      return Surface.HARD;
    case "clay":
      return Surface.CLAY;
    case "grass":
      return Surface.GRASS;
    default:
      return Surface.CARPET;
  }
}

export function parseCalendarPage(
  wikitext: string,
  config: PageConfig,
  season: number,
): ParsedPage {
  const events: RawEvent[] = [];
  const issues: CalendarIssue[] = [];
  const flag = (kind: IssueKind, text: string) => issues.push({ kind, tour: config.tour, text });
  const text = stripNoise(wikitext);

  const start = text.search(/^==\s*Schedule\s*==\s*$/m);
  if (start < 0) {
    flag("unparsed-row", 'No "Schedule" section found');
    return { events, issues };
  }
  const afterStart = text.slice(start + 1);
  const next = afterStart.search(/\n==[^=]/);
  const schedule = next < 0 ? afterStart : afterStart.slice(0, next);

  // Month sections: "=== January ===" followed by one or more tables.
  const sections = schedule.split(/^===\s*([^=\n]+?)\s*===\s*$/m);
  for (let i = 1; i < sections.length; i += 2) {
    const heading = sections[i].trim();
    const headingMonth = MONTH_NAMES.indexOf(heading.toLowerCase());
    const body = sections[i + 1] ?? "";
    if (headingMonth < 0) {
      if (/\bteam\b/i.test(heading)) {
        // A team-events section (Billie Jean King Cup, Davis Cup): out of scope.
        if (body.includes("{|")) flag("team-event", `Section "${heading}" (not imported)`);
      } else if (body.includes("{|")) {
        // Anything else that holds a table is events we would otherwise drop.
        flag("unparsed-row", `Unrecognised schedule heading "${heading}" contains a table; its events were not read`);
      }
      continue;
    }
    const tables: string[] = [];
    for (let at = body.indexOf("{|"); at >= 0; at = body.indexOf("{|", at + 2)) {
      const end = body.indexOf("\n|}", at);
      if (end < 0) {
        flag("unparsed-row", `Unterminated table under "${heading}"`);
        break;
      }
      tables.push(body.slice(at, end));
      at = end;
    }
    if (tables.length === 0) {
      flag("unparsed-row", `No table found under "${heading}"`);
      continue;
    }

    for (const table of tables) {
      let weekDates: { month: number; day: number }[] | null = null;
      for (const rowChunk of table.split(/\n\|-[^\n]*/)) {
        const cells = cellsOf(rowChunk);
        if (cells.length === 0) continue;

        let rest = cells;
        let newWeek = false;
        // A linked date ("[[...|8 Feb]]") is still a date: read the text, not the markup.
        const firstText = stripLinks(cells[0]);
        const weekParsed = parseWeekCell(firstText, season);
        if (weekParsed) {
          weekDates = weekParsed;
          rest = cells.slice(1);
          newWeek = true;
        } else if (looksLikeDateText(firstText)) {
          // A week we cannot read: never reuse the previous week's date for it.
          weekDates = null;
          rest = cells.slice(1);
          newWeek = true;
          flag("unparsed-row", `Week cell not understood: "${cells[0].replace(/\s+/g, " ")}"`);
        }

        const eventIdx = rest.findIndex((c) => c.includes("[[") || SURFACE_LINE.test(c));
        const eventCell = eventIdx >= 0 ? rest[eventIdx] : undefined;
        if (eventCell && eventIdx > 0 && looksLikeEventCell(eventLines(eventCell))) {
          // An event must be the first cell after the week cell. Anything before it
          // is a cell we did not read (an odd or empty week cell, a template), so
          // the week is unknown: never reuse the previous one.
          weekDates = null;
          flag(
            "unparsed-row",
            `A cell before the event "${clean(eventLines(eventCell)[0] ?? "")}" was not understood: "${clean(rest[0]).slice(0, 40)}"`,
          );
          continue;
        }
        if (!eventCell) {
          if (newWeek) flag("unparsed-row", `A new week has no event cell (${heading})`);
          continue; // otherwise a result-only continuation row
        }
        const lines = eventLines(eventCell);
        if (!looksLikeEventCell(lines)) {
          // The first cell of a new week group must be an event. Later rows may hold
          // results (player names), which are not events.
          if (newWeek) flag("unparsed-row", `Event not recognised: ${lines.map(clean).join(" | ").slice(0, 120)}`);
          continue;
        }

        const rawName = lines[0] ?? "";
        const name = clean(rawName);
        const flat = lines.map(clean);
        // Table markup inside a name means the cell was split wrongly. Never import it.
        if (MARKUP_IN_TEXT.test(name) || MARKUP_IN_TEXT.test(flat[1] ?? "")) {
          flag("unparsed-row", `Table markup inside an event name or location: ${flat[0].slice(0, 80)}`);
          continue;
        }

        // Team events and season finals are out of scope: report, never import.
        // The tier is never the first line, which is the event's name.
        const tierLine = flat.find(
          (l, idx) => idx > 0 && (/^(grand slam|atp\b|wta\b|itf\b|challenger\b|masters\b)/i.test(l) || TEAM_LABEL.test(l)),
        );
        const surfaceLine = flat.find((l) => SURFACE_LINE.test(l));
        if (
          TEAM_LABEL.test(name) ||
          (tierLine != null && TEAM_LABEL.test(tierLine)) ||
          (surfaceLine != null && /\bteams?\b/i.test(surfaceLine))
        ) {
          flag("team-event", name);
          continue;
        }
        if ((tierLine && FINALS_LABEL.test(tierLine)) || FINALS_LABEL.test(name)) {
          flag("season-finals", name);
          continue;
        }
        if (!surfaceLine && tierLine == null) {
          flag("unparsed-row", flat.join(" | ").slice(0, 160));
          continue;
        }

        const tierLabel = tierLine ?? "";
        const tier = config.tierMap[tierLabel];
        if (!tier) {
          flag("unknown-tier", `${name} (${tierLabel || "no tier"})`);
          continue;
        }
        if (!surfaceLine) {
          flag("no-surface", name);
          continue;
        }

        // Location is the line after the name: "City, Country" or "A / B, Country".
        const locRawIdx = lines.findIndex(
          (l, idx) => idx > 0 && /,/.test(clean(l)) && !SURFACE_LINE.test(clean(l)) && clean(l) !== tierLabel,
        );
        const locRaw = locRawIdx > 0 ? lines[locRawIdx] : "";
        const parts = splitCityCountry(locRaw);
        const city = parts ? clean(parts.city) : "";
        const countryName = parts ? clean(parts.country) : "";
        if (!parts || !city || !countryName) {
          flag("no-location", name);
          continue;
        }

        if (!weekDates || weekDates.length === 0) {
          flag("no-date", name);
          continue;
        }
        // A "January" table can list the last days of December, and the reverse.
        const yearFor = (m: number) =>
          headingMonth === 0 && m === 11 ? season - 1 : headingMonth === 11 && m === 0 ? season + 1 : season;
        const first = weekDates[0];
        const last = weekDates[weekDates.length - 1];
        const startDate = utcDate(yearFor(first.month), first.month, first.day);
        const endDate = addDays(utcDate(yearFor(last.month), last.month, last.day), 6);

        const surfaceToken = /^(hard|clay|grass|carpet)/i.exec(surfaceLine)![1];
        const indoor = /\(i\)/i.test(surfaceLine);
        const drawMatch = /(\d+)\s*S\b/.exec(surfaceLine) ?? /[–-]\s*(\d+)\s*\/\s*\d+\s*$/.exec(surfaceLine);

        const nameTargets = linkTargets(rawName);
        events.push({
          tour: config.tour,
          displayName: name,
          articleTitle: nameTargets[0] || null,
          city,
          // Only the city part: a country article must never supply coordinates.
          cityTitles: linkTargets(parts.city),
          countryName,
          tierLabel,
          tier,
          surface: surfaceOf(surfaceToken),
          indoor,
          drawSize: drawMatch ? Number(drawMatch[1]) : null,
          startDate,
          endDate,
        });
      }
    }
  }
  return { events, issues };
}
