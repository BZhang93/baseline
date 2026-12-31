// Lowercase, accent-free, punctuation-light key for comparing names across
// sources ("Mérida" == "Merida", "'s-Hertogenbosch" == "s-hertogenbosch").
export function normalizeKey(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['‘’`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// "Aug 3": how the app already labels repeat events at one venue.
export function shortDate(d: Date): string {
  return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`;
}
