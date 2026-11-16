// How durations and distances are written for the coach's model. Spelled out, because "60m"
// reads as both 60 minutes and 60 meters.

export function durationWords(sec: number) {
  const s = Math.round(sec);
  if (s < 60) return `${s} sec`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return [h ? `${h} hr` : "", m ? `${m} min` : "", r ? `${r} sec` : ""].filter(Boolean).join(" ");
}

const DISTANCE: Record<string, string> = { m: "meters", km: "km", mi: "miles" };

export function distanceWords(distance: number, unit?: string) {
  return `${distance} ${unit ? (DISTANCE[unit] ?? unit) : "(no unit)"}`;
}
