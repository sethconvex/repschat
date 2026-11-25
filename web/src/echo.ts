// Tells the coach's own voice, picked up by the mic, apart from the user's words. The same
// matching as the iPhone app (ios/Coach/EchoText.swift): the transcript of a coach line is rarely
// exact ("56" for "fifty-six", "Text when you finish" for "Say done when you finish"), and
// matching only exact words let those through as the user's turn, so the coach answered itself.

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** 56 as ["fifty", "six"], up to the millions; the words a reply spells numbers with. */
function spell(n: number): string[] {
  if (n < 20) return [ONES[n]];
  if (n < 100) return [TENS[Math.floor(n / 10)], ...(n % 10 ? [ONES[n % 10]] : [])];
  for (const [size, word] of [[1_000_000, "million"], [1000, "thousand"], [100, "hundred"]] as const) {
    if (n >= size) return [...spell(Math.floor(n / size)), word, ...(n % size ? spell(n % size) : [])];
  }
  return [String(n)];
}

function root(w: string) {
  if (w.endsWith("'s")) w = w.slice(0, -2);
  w = w.replace(/^'+|'+$/g, "");
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return w;
}

/** Lowercase words, one spelling each: numbers spelled out, no possessive or plural s. */
export function words(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/’/g, "'")
    .split(/[^a-z0-9']+/)
    .filter(Boolean)
    .flatMap((w) => {
      const m = /^(\d+)([a-z]*)$/.exec(w);
      return m && Number(m[1]) < 1e9 ? spell(Number(m[1])) : [w];
    })
    .map(root)
    .filter(Boolean);
}

/** A heard word is the coach's word, or the start of it cut off ("alter" for "alternating"). */
const same = (heard: string, coach: string) => heard === coach || (heard.length >= 4 && coach.startsWith(heard));

/** Where `ws` sits in `coach` shortly after position `after` (anywhere, for the first word). */
function find(ws: string[], coach: string[], after: number | null): number | null {
  const from = after === null ? 0 : after + 1;
  const to = after === null ? coach.length - ws.length : Math.min(coach.length - ws.length, after + 6);
  for (let p = from; p <= to; p++) if (ws.every((w, k) => same(w, coach[p + k]))) return p;
  return null;
}

/**
 * What's left of `heard` after the leading part that is the coach's `echo`. The echo part follows
 * the coach's words in order, a few words of slack at a time. One stray word between two of the
 * coach's counts as misheard; two in a row are the user talking. A stray is only trusted inside
 * at least three of the coach's words, so "Yes, start it" to "Ready to start it?" stays the user's.
 */
export function userPart(heard: string, echo: string): string {
  const parts = heard.trim().split(/\s+/).filter(Boolean);
  const coach = words(echo);
  if (!coach.length) return heard.trim();
  let at: number | null = null;
  let end = 0;
  let matched = 0;
  let strays = 0;
  let lastStray = false;
  for (let i = 0; i < parts.length; i++) {
    const ws = words(parts[i]);
    if (!ws.length) continue;
    const p = find(ws, coach, at);
    if (p !== null) {
      at = p + ws.length - 1;
      matched += ws.length;
      lastStray = false;
      if (strays === 0 || matched >= 3) end = i + 1;
      continue;
    }
    if (lastStray || i + 1 >= parts.length) break;
    lastStray = true;
    strays++;
  }
  return parts.slice(end).join(" ");
}

const CUT_IN = new Set(["stop", "wait", "pause", "hold", "hang", "shh", "quiet", "enough", "no"]);
/** Enough of the user to stop the coach: two words, or one like "stop" or "wait". */
export function isCutIn(part: string) {
  const w = words(part);
  return w.length >= 2 || (w.length === 1 && CUT_IN.has(w[0]));
}

/** The same words, whatever the transcription did to spelling or punctuation. */
export const sameWords = (a: string, b: string) => words(a).join(" ") === words(b).join(" ");
