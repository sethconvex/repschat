// The UI format the apps render (ios/Coach/Screen*.swift, web/src/screen.tsx). Screens are
// built on the server (convex/ui.ts) as trees of these nodes, so a layout changes with a Convex
// deploy, not an app release. The apps draw each node with native views; nothing here is code.
//
// Rules for changing it:
// - Add node types and fields; don't change what an existing one means. Old apps skip a node
//   type they don't know (or show its `fallback`), and ignore fields they don't know.
// - A new node type bumps RENDERER. The app sends the version it draws, and builders can check
//   it (ctx.renderer >= 2) before using the new type.

export const RENDERER = 1;

/** Named colors, so both apps keep their own palette. */
export type Tone = "accent" | "green" | "yellow" | "red" | "pink" | "blue" | "gray" | "primary" | "secondary";

/** Text styles, from biggest to smallest. `giant` is a clock across a room. */
export type TextStyle = "giant" | "largeTitle" | "title" | "title2" | "headline" | "body" | "subheadline" | "callout" | "footnote" | "caption" | "caption2";

export type DateStyle = "date" | "dateTime" | "relative";

/** What a button (or a tapped row) does. */
export type Action =
  // A public Convex mutation, with its args. `{ fromInput: "key" }` in args is replaced by the
  // value of the input with that key on this screen (a number if it reads as one).
  | { kind: "mutation"; name: string; args?: Record<string, unknown> }
  // Say this to the coach, as if typed.
  | { kind: "say"; text: string }
  // Read this aloud in the coach's voice, without asking the model.
  | { kind: "speak"; text: string }
  // Push another screen.
  | { kind: "open"; screen: string; args?: Record<string, unknown>; title?: string }
  // Change this screen's state; the screen is built again with it (see Screen.state).
  | { kind: "set"; key: string; value: unknown }
  // Something only the app can do: "mic", "camera", "backSensor", "settings", "addSet",
  // "xray" (open the X-ray for `arg`, a message id), "dismissCover".
  | { kind: "local"; name: string; arg?: string };

export type Confirm = { title: string; message?: string; button: string; destructive?: boolean };

type Base = {
  /** Stable identity, so the app can animate changes and keep scroll position. */
  id?: string;
  /** Hidden before / after these server times (ms), checked on the phone's synced clock. */
  showFrom?: number;
  showUntil?: number;
  /** Fill the free space along the parent stack. */
  grow?: boolean;
  /** Padding inside, in points. */
  pad?: number;
  /** A fixed width, in points (a side column). */
  width?: number;
  /** Drawn in place of a node type this app doesn't know. */
  fallback?: Node;
};

export type Node = Base &
  (
    | { t: "stack"; dir?: "v" | "h" | "z"; gap?: number; align?: "start" | "center" | "end"; children: Node[] }
    | { t: "card"; tone?: Tone; outline?: Tone; gap?: number; dir?: "v" | "h"; children: Node[] }
    | { t: "scroll"; gap?: number; children: Node[]; bottom?: boolean }
    | { t: "spacer"; size?: number }
    | { t: "divider" }
    // With `date` (server ms), the phone writes the date in its own time zone and language in
    // place of `text`: "date" (Nov 14, 2026), "dateTime" (with the time) or "relative" (5 min ago).
    | { t: "text"; text: string; date?: number; dateStyle?: DateStyle; style?: TextStyle; tone?: Tone; bold?: boolean; mono?: boolean; italic?: boolean; strike?: boolean; lines?: number; align?: "start" | "center" | "end" }
    | { t: "icon"; name: string; tone?: Tone; size?: number }
    // An exercise's picture. `thumb` is a square crop, `size` points wide.
    // `url`: a saved picture, for the watch, which can't ask the server for one.
    | { t: "picture"; exercise: string; size?: number; thumb?: boolean; url?: string }
    | { t: "progress"; value: number; tone?: Tone }
    | { t: "badge"; text: string; tone?: Tone }
    // A countdown, drawn on the phone against the server clock. Before `startsAt` it counts the
    // rest in front of it ("Get ready"). With `perSideSec`, each side in turn.
    | {
        t: "timer";
        startsAt: number;
        endsAt: number;
        durationSec: number;
        perSideSec?: number;
        label: string;
        exercise?: string;
        style: "row" | "ring" | "digits" | "giant" | "bar";
        tone?: Tone;
      }
    // Counts up from `startedAt`.
    | { t: "stopwatch"; startedAt: number; label: string; exercise?: string; style: "row" | "digits" | "giant"; tone?: Tone }
    | { t: "button"; label?: string; icon?: string; style?: "primary" | "secondary" | "plain" | "destructive" | "chip"; tone?: Tone; action: Action; confirm?: Confirm; size?: "small" | "regular" | "large" }
    // Choose one; the choice is the screen's state `key`, so the screen is built again with it.
    | { t: "picker"; key: string; value: string; options: Array<{ value: string; label: string }> }
    // A text box. Its value is the screen input `key`, for actions to use ({ fromInput: key }; Convex values reject field names that start with "$").
    // With `stateKey`, typing also sets that state (a search box), so the screen rebuilds.
    | { t: "input"; key: string; placeholder: string; keyboard?: "text" | "number" | "decimal"; stateKey?: string; submit?: Action }
    | { t: "labeled"; label: string; value: string; date?: number; dateStyle?: DateStyle }
    // `spark`: a small trend line with no axes or points, for a row in a list.
    | { t: "chart"; points: Array<{ x: number; y: number }>; xIsDate?: boolean; includesZero?: boolean; height?: number; tone?: Tone; caption?: string; spark?: boolean }
    // A native grouped list. Rows open a screen or act when tapped, and can swipe.
    | { t: "list"; sections: Section[]; searchKey?: string; searchValue?: string }
    // Folded away until tapped; the app keeps whether it's open.
    | { t: "disclosure"; label: string; children: Node[] }
    // A piece only the app can draw: "transcript", "mic", "sensors", "camera", "heartRateAsk",
    // "error", "timerWorkflow", "hints".
    | { t: "slot"; name: string }
  );

export type Section = { id?: string; title?: string; footer?: string; rows: Row[] };

export type Row = {
  id?: string;
  content: Node;
  tap?: Action;
  confirm?: Confirm;
  swipe?: Array<{ label: string; action: Action; destructive?: boolean }>;
};

/** One screen as the app shows it. */
export type Screen = {
  title?: string;
  /** Buttons in the top bar. */
  toolbar?: Node[];
  root: Node;
  /**
   * Shown over the whole screen while set (a timer across the room, say). Its `key` changes
   * for each new cover, so one the user closed stays closed.
   */
  cover?: { key: string; root: Node };
  /** Hide the app's bars (title, toolbar, tabs), for a phone across the room. */
  bare?: boolean;
  /** The screen state it was built with, echoed back so the app can keep it. */
  state?: Record<string, unknown>;
};
