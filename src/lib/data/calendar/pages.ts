// The Wikipedia pages the calendar import reads, one config per tour. Adding the
// Challenger or WTA 125 pages later means adding an entry here (and a parser
// override only if their table layout differs); nothing else changes.
import type { PageConfig } from "./wikitext";

export const ATP_PAGE: PageConfig = {
  tour: "ATP",
  page: (season) => `${season}_ATP_Tour`,
  tierMap: {
    "Grand Slam": "GRAND_SLAM",
    "ATP Masters 1000": "ATP_1000",
    "ATP 1000": "ATP_1000",
    "Masters 1000": "ATP_1000",
    "ATP 500": "ATP_500",
    "ATP 250": "ATP_250",
  },
  minEvents: 40,
};

export const WTA_PAGE: PageConfig = {
  tour: "WTA",
  page: (season) => `${season}_WTA_Tour`,
  tierMap: {
    "Grand Slam": "GRAND_SLAM",
    "WTA 1000": "WTA_1000",
    "WTA 1000 Mandatory": "WTA_1000",
    "WTA 1000 Non-Mandatory": "WTA_1000",
    "WTA 500": "WTA_500",
    "WTA 250": "WTA_250",
  },
  minEvents: 35,
};

// Phase 1. Challenger and WTA 125 are the fast follow: add their configs here.
export const CALENDAR_PAGES: Record<string, PageConfig> = {
  atp: ATP_PAGE,
  wta: WTA_PAGE,
};
