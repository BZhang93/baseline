// Season calendar import (BRA-250). Reads a season's ATP and WTA calendars from
// Wikipedia, compares them with the database and prints a report. It writes
// nothing unless --write is passed, and refuses to write while the report has
// blocking problems.
//
//   pnpm ingest:calendar --season 2027                 # dry run, ATP + WTA
//   pnpm ingest:calendar --season 2027 --tour wta      # dry run, one tour
//   pnpm ingest:calendar --season 2027 --write         # apply the reviewed report
//
// Challenger and WTA 125 are the next tours to add (see calendar/pages.ts).
// Events are only ever added or updated, never deleted: events missing from the
// page are listed in the report for a person to decide.
//
// Runs where there is internet and database access (DIRECT_URL, like the seed).
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import { promoteIfValid, formatValidationReport } from "../src/lib/data/ingest";
import { CALENDAR_PAGES } from "../src/lib/data/calendar/pages";
import { snapshotFileName } from "../src/lib/data/calendar/fetch";
import { calendarSource, planCalendarImport, type CalendarDeps } from "../src/lib/data/calendar/run";
import { formatReport } from "../src/lib/data/calendar/report";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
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
  const write = process.argv.includes("--write");

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DIRECT_URL ?? process.env.DATABASE_URL }),
  });

  // Raw pages are kept (git-ignored) so a run can be reproduced from its revision.
  const snapDir = path.join(process.cwd(), ".ingest", "wikipedia", String(season));
  mkdirSync(snapDir, { recursive: true });

  const deps: CalendarDeps = {
    fetchFn: (url, init) => fetch(url, init),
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
    const plan = await planCalendarImport({ season, tours }, deps);
    console.log(formatReport(plan.report, write ? "write" : "dry-run"));
    console.log(`\nRaw pages saved in ${path.relative(process.cwd(), snapDir)}/`);

    if (!write) {
      console.log("\nDry run: nothing was written. Review the report, then re-run with --write.");
      return;
    }
    if (plan.report.blocking.length > 0) {
      throw new Error("Refusing to write: the report has blocking problems (see above).");
    }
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
