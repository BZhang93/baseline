// Season calendar import (BRA-250). Reads a season's ATP and WTA calendars from
// Wikipedia, compares them with the database and prints a report. It writes
// nothing unless --write is passed, and refuses to write while the report has
// blocking problems.
//
//   pnpm ingest:calendar --season 2027                 # dry run, ATP + WTA
//   pnpm ingest:calendar --season 2027 --tour wta      # dry run, one tour
//   pnpm ingest:calendar --season 2027 --write --revisions 2027_ATP_Tour=<id>,2027_WTA_Tour=<id>
//                                                       # apply exactly the revisions you reviewed
//   --accept <kind,kind>   let a write proceed past named flagged-row kinds you have read
//
// Challenger and WTA 125 are the next tours to add (see calendar/pages.ts).
// Events are only ever added or updated, never deleted: events missing from the
// page are listed in the report for a person to decide.
//
// Runs where there is internet and database access (DIRECT_URL, like the seed).
import "dotenv/config";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import { promoteIfValid, formatValidationReport } from "../src/lib/data/ingest";
import { CALENDAR_PAGES } from "../src/lib/data/calendar/pages";
import { snapshotFileName } from "../src/lib/data/calendar/fetch";
import {
  calendarSource,
  checkReviewedRevisions,
  parseRevisions,
  planCalendarImport,
  type CalendarDeps,
} from "../src/lib/data/calendar/run";
import { BLOCKING_KINDS, formatReport } from "../src/lib/data/calendar/report";

// Strict flag parsing: "--flag value" and "--flag=value" both work, and an unknown
// flag is an error, so a typo can never silently widen or change a run.
const VALUE_FLAGS = ["--season", "--tour", "--revisions", "--accept"];
const BOOLEAN_FLAGS = ["--write"];
const args = new Map<string, string | true>();
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].indexOf("=");
    const flag = eq < 0 ? argv[i] : argv[i].slice(0, eq);
    const inline = eq < 0 ? undefined : argv[i].slice(eq + 1);
    if (BOOLEAN_FLAGS.includes(flag) && inline === undefined) {
      args.set(flag, true);
    } else if (VALUE_FLAGS.includes(flag)) {
      const value = inline ?? argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      args.set(flag, value);
    } else {
      throw new Error(`Unknown option "${argv[i]}". Options: ${[...VALUE_FLAGS, ...BOOLEAN_FLAGS].join(", ")}`);
    }
  }
}
function arg(name: string): string | undefined {
  const v = args.get(name);
  return typeof v === "string" ? v : undefined;
}

async function main() {
  const seasonArg = arg("--season");
  const season = Number(seasonArg);
  if (!seasonArg || !Number.isInteger(season) || season < 2000 || season > 2100) {
    throw new Error("--season is required, e.g. --season 2027");
  }
  const tours = (arg("--tour") ?? Object.keys(CALENDAR_PAGES).join(",")).toLowerCase().split(",").map((t) => t.trim());
  for (const t of tours) {
    if (!CALENDAR_PAGES[t]) {
      throw new Error(`--tour "${t}" is not supported yet (supported: ${Object.keys(CALENDAR_PAGES).join(", ")})`);
    }
  }
  const write = args.has("--write");
  const accept = (arg("--accept") ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  const acceptable = BLOCKING_KINDS.filter((k) => k !== "page-error");
  for (const k of accept) {
    if (!(acceptable as readonly string[]).includes(k)) {
      throw new Error(`--accept "${k}" is not a kind that can be accepted. Kinds: ${acceptable.join(", ")} (page-error cannot be accepted)`);
    }
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DIRECT_URL ?? process.env.DATABASE_URL }),
  });

  // Raw pages are kept (git-ignored) so a run can be reproduced from its revision.
  const snapDir = path.join(process.cwd(), ".ingest", "wikipedia", String(season));
  mkdirSync(snapDir, { recursive: true });

  // A dry run looks coordinates up and saves them; a write uses only that saved file,
  // so it applies the coordinates that were reviewed, never a fresh lookup.
  const geoFile = path.join(snapDir, "geocode.json");

  const deps: CalendarDeps = {
    geo: write
      ? { cached: existsSync(geoFile) ? JSON.parse(readFileSync(geoFile, "utf8")) : {} }
      : { cached: null, save: (m) => writeFileSync(geoFile, JSON.stringify(m, null, 2)) },
    // A stalled connection must not hang the run.
    fetchFn: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
    saveSnapshot: (s) => writeFileSync(path.join(snapDir, snapshotFileName(s)), s.wikitext),
    db: {
      async existingEvents(s) {
        const rows = await prisma.tournament.findMany({
          where: { edition: s },
          include: { _count: { select: { scheduleItems: true } } },
        });
        return rows.map((r) => ({
          id: r.id,
          name: r.name,
          tour: r.tour,
          tier: r.tier,
          city: r.city,
          country: r.country,
          countryCode: r.countryCode,
          lat: r.lat,
          long: r.long,
          surface: r.surface,
          startDate: r.startDate,
          endDate: r.endDate,
          drawSize: r.drawSize,
          entryDeadline: r.entryDeadline,
          scheduleCount: r._count.scheduleItems,
        }));
      },
      async priorEvents(s) {
        return prisma.tournament.findMany({ where: { edition: s }, select: { name: true, drawSize: true } });
      },
      async geoRows() {
        const rows = await prisma.tournament.findMany({
          where: { lat: { not: null }, long: { not: null } },
          distinct: ["city", "country"],
          select: { city: true, country: true, countryCode: true, lat: true, long: true },
        });
        return rows.map((r) => ({ ...r, lat: r.lat as number, long: r.long as number }));
      },
      async categories() {
        const rows = await prisma.tournamentCategory.findMany();
        return rows.map((r) => ({
          tour: r.tour,
          tier: r.tier,
          season: r.season,
          pointsByRound: r.pointsByRound as Record<string, number>,
          prizeMoneyByRound: r.prizeMoneyByRound as Record<string, number>,
          currency: r.currency,
          source: r.source,
        }));
      },
    },
  };

  try {
    const plan = await planCalendarImport({ season, tours, accept }, deps);
    console.log(formatReport(plan.report, write ? "write" : "dry-run"));
    console.log(`\nRaw pages saved in ${path.relative(process.cwd(), snapDir)}/`);

    if (!write) {
      console.log("\nDry run: nothing was written. Review the report, then re-run with --write.");
      return;
    }
    if (plan.report.blocking.length > 0) {
      const hint = plan.report.blocking.some((b) => b.includes("no-coordinates"))
        ? "\nCoordinates come from the file the dry run saves; re-run the dry run first and review it."
        : "";
      throw new Error("Refusing to write: the report has blocking problems (see above)." + hint);
    }
    // Only the exact page revisions a person reviewed may be applied.
    const revisionProblems = checkReviewedRevisions(plan.report.revisions, parseRevisions(arg("--revisions")));
    if (revisionProblems.length > 0) {
      throw new Error(
        "Refusing to write:\n  - " +
          revisionProblems.join("\n  - ") +
          `\nTo apply what the dry run showed, pass: --revisions ${plan.report.revisions.map((v) => `${v.title}=${v.revid}`).join(",")}`,
      );
    }
    console.log(`\nTarget database host: ${new URL(process.env.DIRECT_URL ?? process.env.DATABASE_URL ?? "postgres://unset").hostname}`);
    if (plan.writes.tournaments.length === 0) {
      console.log("\nNothing to write: the database already matches the page.");
      return;
    }

    // The same validate -> promote gate the seed uses. prune:false because this
    // source covers only some tours, so it must never delete other events. Note:
    // the loader is not yet one transaction (BRA-190), so an interruption can leave
    // a partial write; re-running is safe and finishes it.
    const result = await promoteIfValid(
      prisma,
      calendarSource(`wikipedia-calendar-${season}`, plan.writes),
      { expectedSeason: season },
      { prune: false },
    );
    console.log("\n" + formatValidationReport(result.report));
    if (!result.promoted) throw new Error("Validation failed: nothing was written.");
    console.log(
      `\nWrote ${result.result!.tournaments} event(s) and ${result.result!.categories} points/prize table(s).`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
