// What Freebuff's own screen says, read the way the host reads its built-in
// agents: capture the pane, then classify top-down -- a blocking dialog first,
// then the working status line, then parked at the prompt.
//
// The host's native detectors do this in-process against their tmux surface. A
// plugin has no pane RPC, so this asks the host CLI (`aoe session capture`) for
// the same text. A failed capture is unknown, not idle: the caller leaves the
// previous claim alone and it decays on its own. Nothing here invents state from
// timestamps, so a pane that says "working" is running even if no file moved.

import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Where a Homebrew or cargo install of the CLI tends to land. */
const KNOWN_LOCATIONS = [
  "/opt/homebrew/bin/aoe",
  "/usr/local/bin/aoe",
  path.join(os.homedir(), ".local", "bin", "aoe"),
  path.join(os.homedir(), ".cargo", "bin", "aoe"),
];

let resolvedBinary: string | null | undefined;

/**
 * Locate the host CLI. The daemon's PATH is not the login shell's, so a bare
 * `aoe` is not enough: check PATH, then the usual install locations, and cache
 * the answer for the process lifetime.
 */
export function resolveAoeBinary(explicit: string | undefined = process.env.AOE_BIN): string | null {
  if (explicit) return explicit;
  if (resolvedBinary !== undefined) return resolvedBinary;
  const executable = (candidate: string): boolean => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, "aoe");
    if (executable(candidate)) {
      resolvedBinary = candidate;
      return resolvedBinary;
    }
  }
  resolvedBinary = KNOWN_LOCATIONS.find(executable) ?? null;
  return resolvedBinary;
}

/** Lines of scrollback the classifier looks at; the chrome sits at the bottom. */
export const CAPTURE_LINES = 60;

/** How long one capture may take before the session counts as unknown. */
const CAPTURE_TIMEOUT_MS = 4_000;

export type PaneState = "waiting" | "running" | "idle" | "error";

/** Rows a dialog's caption may sit above its close row. */
const DIALOG_CAPTION_ROWS = 2;

/** The captioned top border of a boxed dialog, `╭─── Some questions for you ───╮`. */
const DIALOG_TOP = /^[ \t]*╭─+[ \t]+(.*?)[ \t]+─+╮[ \t]*$/;

/** A row inside a boxed dialog carrying the modal's close affordance. */
const DIALOG_CLOSE_ROW = /^[ \t]*│.*Close ✕.*│[ \t]*$/;

/**
 * The failed-admission box's actions row, `Enter: retry  Esc: back to draft`.
 * Only this state of that box blocks on the user: the same box also carries a
 * steering wait (`Enter: change model`), a confirmation and a takeover, none of
 * which this plugin answers.
 */
const RETRY_ACTION_ROW = /^[ \t]*│[ \t]*Enter: retry[ \t]+Esc: back to draft[ \t]*│[ \t]*$/;

/** That box has no caption, so its bottom border is plain. */
const PLAIN_BOX_BOTTOM = /^[ \t]*╰─+╯[ \t]*$/;

/**
 * A panel drawn over the composer: Freebuff uses both rounded and square
 * borders. The panel's body sits between its top and bottom border, and nothing
 * below the panel may be a composer.
 */
const CARD_TOP = /^[ \t]*[╭┌]─+[^╮┐]*[╮┐][ \t]*$/;
const CARD_BOTTOM = /^[ \t]*[╰└]─+[╯┘][ \t]*$/;

/** Rows a bottom panel may span; Freebuff's cards are much shorter. */
const MAX_PANEL_ROWS = 30;

/**
 * The concurrent-session box's message and its one action. Both are required:
 * the body alone can be quoted, and the action alone says nothing about which
 * panel drew it.
 */
const CONCURRENT_LIMIT_MESSAGE =
  /(?:Your concurrent-session limit across CLI and Desktop is reached\.\s*Take over to stop another session and use its slot here\.|Limited access without a subscription allows one session across CLI and Desktop\.\s*Take over to stop the other session and use it here\.|Your paid session is in use elsewhere\.\s*Take over to move it here and stop its current instance\.)/i;
const CONCURRENT_LIMIT_ACTION = /^Enter: take over[ \t]+Esc: back to draft$/;

/** The out-of-credits card and its one action. */
const OUT_OF_CREDITS_TITLE = /^Out of credits$/i;
const OUT_OF_CREDITS_ACTION = /^Press Enter to buy more credits$/i;

/** A subscription limit card: the refusal plus when the window resets. */
const SUBSCRIPTION_LIMIT = /\b(?:(?:5[ -]?hour)|weekly|subscription) limit reached\b/i;
const RESET_COPY = /\b(?:resets?|renews?|renewal)\b/i;

/** Captions of the dialogs that block on the user. */
const WAITING_DIALOG = /Some questions for you|Do you want to (?:proceed|allow|continue)|concurrent[- ]session limit/i;

/**
 * A confirmation asked at the composer instead of in a boxed dialog: the inline
 * `(y/n)` prompts, and the modal Freebuff draws instead of delivering a message
 * once the account is over its concurrent-session limit.
 *
 * The question ends where the row does: `Do you want to proceed? That depends
 * on the cost.` is prose that opens with the words, not a question put to the
 * user.
 */
const INLINE_PROMPT =
  /^[ \t]*(?:\(y\/n\)|\[y\/N\]|Do you want to (?:proceed|allow|continue)\?(?:[ \t]*(?:\(y\/n\)|\[y\/N\]))?|You have reached the concurrent[- ]session limit\.?)[ \t]*$/i;

/**
 * A caption that says the dialog reports a failure rather than asking
 * anything. Only the caption counts: the body of a question is free text and
 * may well mention an error.
 */
const ERROR_DIALOG = /\b(?:error|failed|failure)\b/i;

/** Freebuff's live turn status line. */
const STATUS_LINE = /^[ \t]*(?:working|thinking)\.\.\.[^\n]*■[ \t]*Esc\b[ \t]*$/;

/**
 * The input prompt. Freebuff draws it inside a rounded box (with blank rows)
 * since 0.2.36, so the prompt row starts with a border column; the focused
 * composer shows `▍`, an unfocused one `❯`.
 */
const PROMPT_LINE = /^[ \t]*(?:│[ \t]*)?(?:❯|▍)/;

/** The top border of that input box, which is the prompt row's frame. */
const INPUT_BOX_TOP = /^[ \t]*╭─+╮[ \t]*$/;

/**
 * The panel Freebuff draws over the composer instead of the input box: a
 * message typed while the turn is still running is held until it ends. The
 * composer is gone, so the live-turn status line sits above this panel.
 */
const QUEUED_MESSAGE = /^[ \t]*│.*Your message is saved.*│[ \t]*$/;

/** The square top border of that panel. */
const PANEL_TOP = /^[ \t]*┌─+┐[ \t]*$/;

/**
 * Rows that may sit between the status line and the composer: borders and
 * blanks, in either the rounded frame of the input box or the square frame of
 * the panels Freebuff draws in its place.
 */
const CHROME_ROW = /^[ \t]*[│╭╮╰╯─┌┐└┘]*[ \t]*$/;

/** How far above the prompt the status line may sit; the input box is a few rows tall. */
const MAX_CHROME_ROWS = 12;

/** How far above the panel's text its top border may sit. */
const PANEL_TOP_ROWS = 2;

/**
 * True when this row is the queued-message panel's own text, with the panel's
 * top border just above it.
 *
 * The phrase alone is not enough: a session can quote it in the transcript, and
 * an unchecked match there would anchor a status line that is nowhere near the
 * composer.
 */
function isQueuedPanel(lines: readonly string[], index: number): boolean {
  if (!QUEUED_MESSAGE.test(lines[index])) return false;
  for (let above = index - 1; above >= 0 && above >= index - PANEL_TOP_ROWS; above -= 1) {
    if (PANEL_TOP.test(lines[above])) return true;
  }
  return false;
}

/**
 * True when a live-turn status line sits in the chrome above the composer.
 *
 * Read from the composer upward: only blank and border rows may separate it
 * from the status line, so the phrase quoted in the transcript -- agent prose,
 * or the prompt quoted back -- never counts, and a status line far up the
 * scrollback is out of reach. The composer is either the prompt row or the
 * panel that replaces it while a message is queued. Reading up from the
 * composer rather than down from the status line reaches the same rows, because
 * each side stops at the first row that is neither status nor chrome.
 */
function statusAbovePrompt(lines: readonly string[]): boolean {
  for (let anchor = 0; anchor < lines.length; anchor += 1) {
    const line = lines[anchor];
    const composer = PROMPT_LINE.test(line) || INPUT_BOX_TOP.test(line) || isQueuedPanel(lines, anchor);
    if (!composer) continue;
    for (let up = anchor - 1; up >= 0 && up >= anchor - MAX_CHROME_ROWS; up -= 1) {
      if (STATUS_LINE.test(lines[up])) return true;
      if (!CHROME_ROW.test(lines[up])) break;
    }
  }
  return false;
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex -- matching the escape byte is the point
  return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
}

/** The composer a dialog would have replaced: prompt, input box, queued panel. */
function isComposerFrame(lines: readonly string[], index: number): boolean {
  const row = lines[index];
  return PROMPT_LINE.test(row) || INPUT_BOX_TOP.test(row) || isQueuedPanel(lines, index);
}

/**
 * The caption of the dialog drawn at the bottom of the pane, or null when the
 * bottom of the pane is the composer: a boxed panel with a composer under it is
 * output the session printed or quoted, not a dialog waiting on the user.
 */
function bottomDialog(lines: readonly string[]): string | null {
  for (let close = lines.length - 1; close >= 0; close -= 1) {
    if (!DIALOG_CLOSE_ROW.test(lines[close])) continue;
    // A body row can repeat those words, so only a caption over the row opens it.
    for (let top = close - 1; top >= Math.max(0, close - DIALOG_CAPTION_ROWS); top -= 1) {
      const found = DIALOG_TOP.exec(lines[top]);
      if (found === null) continue;
      // A dialog replaces the composer, so any composer under the close row
      // means the box was printed: its border belongs to the composer, and a
      // dialog the pane cuts off has no composer below it at all.
      for (let below = close + 1; below < lines.length; below += 1) {
        if (isComposerFrame(lines, below)) return null;
      }
      return found[1];
    }
  }
  return null;
}

/**
 * True when the failed-admission box is the bottom-most thing on screen: its
 * actions row sits directly above the box's closing border, with nothing -- a
 * composer included -- under it. A box the session printed or quoted has its
 * composer or footer below, so it never counts.
 */
function retryBoxAtBottom(lines: readonly string[]): boolean {
  let bottom = lines.length - 1;
  while (bottom >= 0 && lines[bottom].trim() === "") bottom -= 1;
  if (bottom < 1 || !PLAIN_BOX_BOTTOM.test(lines[bottom])) return false;
  return RETRY_ACTION_ROW.test(lines[bottom - 1]);
}

/** Strip a panel's frame column and padding, leaving its body text. */
function unframePanel(line: string): string {
  return line
    .replace(/^[ \t]*[│┃]/, "")
    .replace(/[│┃][ \t]*$/, "")
    .replace(/[ \t]+$/, "");
}

/**
 * The body rows of the panel closed by `bottom`, or null when no top border
 * belongs to it. The scan stops at another bottom border, so one panel's rows
 * are never read as another's.
 */
function panelBodyAbove(lines: readonly string[], bottom: number): string[] | null {
  for (let top = bottom - 1; top >= 0 && top >= bottom - MAX_PANEL_ROWS; top -= 1) {
    if (CARD_BOTTOM.test(lines[top])) return null;
    if (!CARD_TOP.test(lines[top])) continue;
    return lines
      .slice(top + 1, bottom)
      .map((line) => unframePanel(line).trim())
      .filter((line) => line !== "");
  }
  return null;
}

/** True when the panel's body is one of the bottom-most limit cards. */
function isLimitPanel(body: readonly string[]): boolean {
  const text = body.join(" ");
  if (CONCURRENT_LIMIT_MESSAGE.test(text) && body.some((row) => CONCURRENT_LIMIT_ACTION.test(row))) {
    return true;
  }
  if (body.some((row) => OUT_OF_CREDITS_TITLE.test(row)) && body.some((row) => OUT_OF_CREDITS_ACTION.test(row))) {
    return true;
  }
  return SUBSCRIPTION_LIMIT.test(text) && body.some((row) => RESET_COPY.test(row));
}

/**
 * True when a limit or credits panel is the bottom-most blocking surface.
 *
 * Only the bottom-most framed panel is read: an older card above a different
 * panel is transcript content, not what the session is blocked on. The panel
 * must also have no composer under it, so a box the session printed or quoted
 * above its prompt never counts. Reading inside a complete frame keeps text
 * quoted without a border from matching either.
 */
function limitPanelAtBottom(lines: readonly string[]): boolean {
  let bottom = -1;
  for (let row = lines.length - 1; row >= 0; row -= 1) {
    if (CARD_BOTTOM.test(lines[row])) {
      bottom = row;
      break;
    }
  }
  if (bottom < 1) return false;
  const body = panelBodyAbove(lines, bottom);
  if (body === null) return false;
  for (let below = bottom + 1; below < lines.length; below += 1) {
    if (isComposerFrame(lines, below)) return false;
  }
  return isLimitPanel(body);
}

/**
 * What the dialog at the bottom of the pane is blocking on, or null when there
 * is no dialog there or its caption says neither.
 */
function blockedOn(lines: readonly string[]): PaneState | null {
  const caption = bottomDialog(lines);
  if (caption === null) return null;
  if (WAITING_DIALOG.test(caption)) return "waiting";
  if (ERROR_DIALOG.test(caption)) return "error";
  return null; // an unrecognised dialog is not a verdict; the composer decides
}

/** How many text rows above the composer a prompt may be drawn in. */
const PROMPT_ROWS = 3;

/**
 * True when a confirmation prompt is asked at the composer.
 *
 * An inline prompt only counts near the composer, where the question is put to
 * the user: a transcript line quoting `(y/n)`, or prose about the session
 * limit, sits further up the scrollback than the rows just above the input, and
 * a live-turn status line ends the walk because the turn is not blocked.
 *
 * Only the bottom-most composer is read, and the walk stops at a composer above
 * it: a prompt the session echoed and answered is scrollback, and the question
 * over it is still there, so a parked session would read as waiting.
 */
function promptAtComposer(lines: readonly string[]): boolean {
  let anchor = lines.length - 1;
  while (anchor >= 0 && !isComposerFrame(lines, anchor)) anchor -= 1;
  if (anchor < 0) return false;
  let rows = 0;
  for (let up = anchor - 1; up >= 0 && up >= anchor - MAX_CHROME_ROWS && rows < PROMPT_ROWS; up -= 1) {
    const row = lines[up];
    if (CHROME_ROW.test(row)) continue;
    if (STATUS_LINE.test(row) || isComposerFrame(lines, up)) return false;
    if (INLINE_PROMPT.test(row)) return true;
    rows += 1;
  }
  return false;
}

/** Classify a captured pane. Unrecognised content is the idle prompt. */
export function classifyPane(text: string): PaneState {
  const lines = stripAnsi(text).split(/\r?\n/);
  const blocked = blockedOn(lines);
  if (blocked !== null) return blocked;
  if (retryBoxAtBottom(lines)) return "waiting";
  // These panels replace the composer and block the session on the user, but
  // they are not questions this plugin answers: `Take over` and buying credits
  // stay in the Freebuff window.
  if (limitPanelAtBottom(lines)) return "waiting";
  if (promptAtComposer(lines)) return "waiting";
  if (statusAbovePrompt(lines)) return "running";
  return "idle";
}

/**
 * Capture one session's visible pane through the host CLI, or null when the
 * capture failed (no such pane, CLI missing, timeout).
 */
export async function capturePane(sessionId: string, binary?: string): Promise<string | null> {
  const cli = binary ?? resolveAoeBinary();
  if (cli === null) return null;
  try {
    const { stdout } = await run(cli, ["session", "capture", sessionId, "-n", String(CAPTURE_LINES)], {
      timeout: CAPTURE_TIMEOUT_MS,
      maxBuffer: 1 << 20,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return null;
  }
}
