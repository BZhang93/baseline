import type { GapView } from "@/lib/tournaments";

// The one acceptance badge (PRD §6.3.1), used everywhere an event shows whether
// the player is likely to get in. Colors: In = green, Out = red, Borderline and
// Unknown = gray; the words carry the meaning too. Every caller passes a GapView
// built by buildCutoffAndGap, so one event reads the same on every screen. The
// picker and swap list skip the Unknown badge so a player with no cutoff data
// does not see "Cutoff N/A" on every row.
export function GapBadge({ gap }: { gap: GapView }) {
  const styles: Record<GapView["status"], string> = {
    in: "bg-green-100 text-green-800",
    borderline: "bg-gray-100 text-gray-700",
    out: "bg-red-100 text-red-800",
    unknown: "bg-gray-100 text-gray-600",
  };
  const spots = gap.spots ?? 0;
  const noun = spots === 1 ? "spot" : "spots";
  const label =
    gap.status === "in"
      ? "You're in"
      : gap.status === "borderline"
        ? `Borderline · ${spots} ${noun}`
        : gap.status === "out"
          ? `${spots} ${noun}${gap.points != null ? ` · ${gap.points} pts` : ""} short`
          : "Cutoff N/A";
  return (
    <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${styles[gap.status]}`}>
      {label}
    </span>
  );
}
