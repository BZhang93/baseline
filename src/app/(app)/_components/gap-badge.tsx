import type { AcceptanceStatus, GapView } from "@/lib/tournaments";

// The one acceptance badge (PRD §6.3.1), used everywhere an event shows whether
// the player is likely to get in. Colors: In = green, Out = red, Borderline and
// Unknown = gray; the words carry the meaning too. `spots` / `points` are
// optional so compact lists that only know the status still render it. Those
// lists (the picker and swap list) skip the Unknown badge, so a player with no
// cutoff data does not see "Cutoff N/A" on every row.
export function GapBadge({
  gap,
}: {
  gap: { status: AcceptanceStatus; spots?: GapView["spots"]; points?: GapView["points"] };
}) {
  const styles: Record<AcceptanceStatus, string> = {
    in: "bg-green-100 text-green-800",
    borderline: "bg-gray-100 text-gray-700",
    out: "bg-red-100 text-red-800",
    unknown: "bg-gray-100 text-gray-600",
  };
  const spots = gap.spots ?? null;
  const points = gap.points ?? null;
  const label =
    gap.status === "in"
      ? "You're in"
      : gap.status === "borderline"
        ? spots != null
          ? `Borderline · ${spots} ${spots === 1 ? "spot" : "spots"}`
          : "Borderline"
        : gap.status === "out"
          ? spots != null
            ? `${spots} ${spots === 1 ? "spot" : "spots"}${points != null ? ` · ${points} pts` : ""} short`
            : "Out of reach"
          : "Cutoff N/A";
  return (
    <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${styles[gap.status]}`}>
      {label}
    </span>
  );
}
