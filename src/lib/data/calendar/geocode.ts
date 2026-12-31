// Looks up coordinates for cities that are not in the database yet, using the
// coordinates on each city's Wikipedia article. Results are marked "wikipedia" in
// the report so a person reviews them before the first write.
import type { FetchFn } from "./fetch";
import type { PlannedEvent } from "./plan";

const API = "https://en.wikipedia.org/w/api.php";
const HEADERS = { "User-Agent": "BaselineCalendarImport/1.0 (tennis tour planner)" };

export interface Coords {
  lat: number;
  long: number;
}

export async function geocodeTitles(titles: string[], fetchFn: FetchFn): Promise<Map<string, Coords>> {
  const out = new Map<string, Coords>();
  const unique = [...new Set(titles.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 40) {
    const batch = unique.slice(i, i + 40);
    const url =
      `${API}?action=query&prop=coordinates&colimit=max&redirects=1&format=json&formatversion=2` +
      `&titles=${encodeURIComponent(batch.join("|"))}`;
    let res: Awaited<ReturnType<FetchFn>>;
    let body: {
      query?: {
        normalized?: { from: string; to: string }[];
        redirects?: { from: string; to: string }[];
        pages?: { title: string; coordinates?: { lat: number; lon: number }[] }[];
      };
    };
    try {
      res = await fetchFn(url, { headers: HEADERS });
      if (!res.ok) continue; // a failed lookup leaves the city "missing", which is flagged
      body = (await res.json()) as typeof body;
    } catch {
      continue; // network or parse failure: same, the city stays "missing" and is flagged
    }
    const q = body.query;
    if (!q?.pages) continue;
    const resolved = new Map<string, string>(); // requested title -> final page title
    for (const t of batch) {
      let cur = t;
      const n = q.normalized?.find((x) => x.from === cur);
      if (n) cur = n.to;
      const r = q.redirects?.find((x) => x.from === cur);
      if (r) cur = r.to;
      resolved.set(t, cur);
    }
    const coordsByPage = new Map(
      q.pages
        .filter((p) => p.coordinates?.[0] != null)
        .map((p) => [p.title, { lat: p.coordinates![0].lat, long: p.coordinates![0].lon }] as const),
    );
    for (const [requested, final] of resolved) {
      const c = coordsByPage.get(final);
      if (c) out.set(requested, c);
    }
  }
  return out;
}

// Fills coordinates for events whose city was not in the database.
export async function fillMissingGeo(planned: PlannedEvent[], fetchFn: FetchFn): Promise<PlannedEvent[]> {
  const missing = planned.filter((p) => p.geoSource === "missing");
  if (missing.length === 0) return planned;
  const coords = await geocodeTitles(missing.flatMap((p) => p.cityTitles), fetchFn);
  return planned.map((p) => {
    if (p.geoSource !== "missing") return p;
    for (const title of p.cityTitles) {
      const c = coords.get(title);
      if (c) return { ...p, input: { ...p.input, lat: c.lat, long: c.long }, geoSource: "wikipedia" as const };
    }
    return p;
  });
}
