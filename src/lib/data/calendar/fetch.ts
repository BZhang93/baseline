// Fetches a Wikipedia page's wikitext and revision ID through the public API.
// The fetch function is injected so tests run offline. The revision ID is kept
// with the text, so any run can be reproduced from the saved page.
export type FetchFn = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface PageSnapshot {
  title: string;
  revid: number;
  wikitext: string;
}

const API = "https://en.wikipedia.org/w/api.php";
// Wikipedia asks API clients to identify themselves; this is a generic name.
const HEADERS = { "User-Agent": "BaselineCalendarImport/1.0 (tennis tour planner)" };

export async function fetchWikitext(title: string, fetchFn: FetchFn): Promise<PageSnapshot> {
  const url =
    `${API}?action=parse&page=${encodeURIComponent(title)}` +
    `&prop=wikitext%7Crevid&redirects=1&format=json&formatversion=2`;
  const res = await fetchFn(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`Wikipedia returned HTTP ${res.status} for ${title}`);
  const body = (await res.json()) as {
    error?: { code?: string; info?: string };
    parse?: { revid?: number; wikitext?: string };
  };
  if (body.error) throw new Error(`Wikipedia page ${title}: ${body.error.code ?? "error"} ${body.error.info ?? ""}`.trim());
  const parse = body.parse;
  if (!parse || typeof parse.wikitext !== "string" || typeof parse.revid !== "number") {
    throw new Error(`Wikipedia page ${title}: unexpected response shape`);
  }
  return { title, revid: parse.revid, wikitext: parse.wikitext };
}

export function snapshotFileName(s: PageSnapshot): string {
  return `${s.title}.rev${s.revid}.wikitext`;
}
