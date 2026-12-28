// Freebuff's own usage readout, read off the top of its TUI pane.
//
// Freebuff shows the account's remaining daily hours in the session header
// (`5:00/5:00 hours remaining`), and the same figures in its model picker
// (`5:00/5:00 hours daily · resets in 4h 12m · 4 hours in wallet`) and account
// surface. The CLI exposes no usage command and no local usage file, so the
// pane is the only source a desk-side plugin can read. The format is measured
// against Freebuff 0.2.39's bundle and the current CLI source (its chat header
// test asserts `5:00/5:00 hours remaining`).
//
// Only the leading rows are searched: the header is pinned at the top of the
// alternate screen, and reading the whole capture would let a transcript
// quotation of the same line look like live usage. Border and padding columns
// are stripped so the boxed and unboxed shapes both read as plain text.

import { stripAnsi } from "./pane.js";

/** Leading rows that may hold the header, account panel, or picker meter. */
const HEADER_ROWS = 45;

/** Leading rows searched for the unframed session-quota line under the header. */
const QUOTA_ROWS = 30;

/** A bare pane snippet (tests, partial captures) still reads without a frame. */
const SHORT_CAPTURE_ROWS = 12;

/** Storybook box borders and blank rows: stripped before joining wrapped text. */
const BORDER_ONLY = /^[┌┐└┘╭╮╰╯─━═]+$/u;

/** A hours figure: clock form `5:00`, a whole/decimal count, and comma grouping. */
const HOURS_AMOUNT = String.raw`\d[\d,]*(?::\d{2})?(?:\.\d+)?`;
const HOURS_REMAINING = new RegExp(
  String.raw`(${HOURS_AMOUNT})\s*\/\s*(${HOURS_AMOUNT})\s*hours?\s+remaining`,
  "i",
);
const HOURS_DAILY = new RegExp(
  String.raw`(${HOURS_AMOUNT})\s*\/\s*(${HOURS_AMOUNT})\s*hours?\s+daily`,
  "i",
);

/** A reset countdown as Freebuff renders it: `2h 3m`, `1d 4h`, `38m`, `now`. */
const RESET_COUNTDOWN = String.raw`[0-9]+d(?: [0-9]+h)?|[0-9]+h(?: [0-9]+m)?|[0-9]+m|now`;
const RESETS_IN = new RegExp(String.raw`resets\s+in\s+(${RESET_COUNTDOWN})`, "i");
const WALLET = /([0-9][\d,]*\s+hours?)\s+in\s+wallet/i;

/** The session quota line beneath the header: `0 of 5 premium sessions used · resets in 2h 3m`. */
const SESSION_QUOTA = new RegExp(
  String.raw`(\d+)\s+of\s+(\d+)\s+(premium\s+sessions?|sessions?)(?:\s+(?:used|starts))?(?:\s*·\s*resets\s+in\s+(${RESET_COUNTDOWN}))?`,
  "i",
);

const BALANCE_UNAVAILABLE = /Balance (?:temporarily )?unavailable/i;

/** Plan names seen in the header and pricing page, normalized to display case. */
const KNOWN_TIERS: Record<string, string> = {
  free: "Free",
  starter: "Starter",
  plus: "Plus",
  pro: "Pro",
  premium: "Premium",
  ultra: "Ultra",
  "ultra pro": "Ultra Pro",
};

export type UsageSource = "hours_remaining" | "hours_daily" | null;

export interface FreebuffUsage {
  /** Left side of the daily figure as Freebuff renders it, e.g. `4:57`. */
  remaining: string | null;
  /** Right side of the daily figure, e.g. `5:00`. */
  limit: string | null;
  remaining_minutes: number | null;
  limit_minutes: number | null;
  /** Decimal hours for arithmetic (minutes / 60), rounded to two decimals. */
  remaining_hours: number | null;
  limit_hours: number | null;
  /** Plan/tier shown in the header (`Free`, `Starter`, `+`, `Premium`, ...), if any. */
  tier: string | null;
  /** Next daily reset countdown, when a picker or account line exposes it. */
  reset_in: string | null;
  /** Wallet balance line, e.g. `4 hours`, when the pane exposes it. */
  wallet: string | null;
  /** Session quota shown under the header (`N of M premium sessions used`). */
  sessions_used: number | null;
  sessions_limit: number | null;
  sessions_kind: "premium" | "standard" | null;
  sessions_reset_in: string | null;
  /** True when the header shows `Balance unavailable` instead of hours. */
  balance_unavailable: boolean;
  source: UsageSource;
}

export interface HoursSessionEntry {
  session_id: string;
  title?: string;
  usage: FreebuffUsage | null;
  /** Epoch ms of the capture the usage came from; null when never read. */
  captured_at: number | null;
}

export interface HoursAccount extends FreebuffUsage {
  session_ids: string[];
}

interface CleanRow {
  text: string;
  /** A boxed TUI row (`│ ... │`), unlike transcript prose. */
  framed: boolean;
}

function cleanRow(line: string): CleanRow {
  const trimmedEnd = line.trimEnd();
  const framed = /^[ \t]*[│┃]/u.test(trimmedEnd);
  const withoutLeft = trimmedEnd.replace(/^[ \t]*[│┃]/u, "");
  const withoutRight = withoutLeft.replace(/[ \t]*[│┃][ \t]*$/u, "");
  return { text: withoutRight.trim(), framed };
}

function parseAmount(value: string): number | null {
  const text = value.replace(/,/g, "");
  if (text.includes(":")) {
    const [hourText, minuteText] = text.split(":");
    const hours = Number(hourText);
    const minutes = Number(minuteText);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || minutes >= 60) return null;
    return Math.round(hours * 60 + minutes);
  }
  const hours = Number(text);
  if (!Number.isFinite(hours) || hours < 0) return null;
  return Math.round(hours * 60);
}

/** A plan/tier label on one header row, or null. */
function parseTier(row: string): string | null {
  const plan = /^([A-Za-z][A-Za-z0-9]*(?:\s+[A-Za-z][A-Za-z0-9]*){0,2})\s+plan\b(?:\s*·.*)?$/i.exec(row);
  if (plan !== null) {
    const raw = plan[1].trim();
    const known = KNOWN_TIERS[raw.toLowerCase()];
    if (known !== undefined) return known;
    if (/^[A-Z][A-Z0-9 ]*$/.test(raw)) return raw.toLowerCase().replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  }
  const dot = /^([A-Za-z][A-Za-z0-9]*(?:\s+[A-Za-z][A-Za-z0-9]*){0,2})\s*·\s*(.+)$/.exec(row);
  if (dot !== null) {
    const raw = dot[1].trim();
    const rest = dot[2];
    const known = KNOWN_TIERS[raw.toLowerCase()];
    if (known !== undefined && /\b(?:hours?|today|week|month|resets?)\b/i.test(rest)) return known;
    if (/^[A-Z][A-Z0-9 ]*$/.test(raw) && /\b(?:hours?|today|week|month)\b/i.test(rest)) {
      return raw.toLowerCase().replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
    }
  }
  return null;
}

/**
 * The usage lines in a captured pane, or null when the capture has none. A
 * malformed or unknown screen returns null rather than invented numbers.
 */
export function parsePaneUsage(text: string): FreebuffUsage | null {
  const lines = stripAnsi(text).split(/\r?\n/);
  const rows = lines
    .slice(0, HEADER_ROWS)
    .map(cleanRow)
    .filter((row) => row.text !== "" && !BORDER_ONLY.test(row.text));
  if (rows.length === 0) return null;

  // Freebuff draws the header and picker meter inside boxed rows. Reading only
  // framed rows keeps an unframed transcript quotation from passing as the
  // meter; a short bare snippet without a border still parses as a fallback.
  const framedRows = rows.filter((row) => row.framed).map((row) => row.text);
  const meteredRows =
    framedRows.length > 0 ? framedRows : lines.length <= SHORT_CAPTURE_ROWS ? rows.map((row) => row.text) : [];
  // Header rows wrap at narrow widths, so match on the joined leading block
  // while keeping individual rows for per-line fields like the tier.
  const headerText = meteredRows.join(" ").replace(/\s+/g, " ");

  let source: UsageSource = null;
  let remaining: string | null = null;
  let limit: string | null = null;
  const remainingMatch = HOURS_REMAINING.exec(headerText);
  const dailyMatch = HOURS_DAILY.exec(headerText);
  if (remainingMatch !== null) {
    remaining = remainingMatch[1];
    limit = remainingMatch[2];
    source = "hours_remaining";
  } else if (dailyMatch !== null) {
    remaining = dailyMatch[1];
    limit = dailyMatch[2];
    source = "hours_daily";
  }

  let reset_in: string | null = null;
  let wallet: string | null = null;
  const dailyRow = meteredRows.find((row) => HOURS_DAILY.test(row));
  const dailyText = dailyRow ?? (dailyMatch !== null ? headerText.slice(dailyMatch.index, dailyMatch.index + 180) : null);
  if (dailyText !== null) {
    const reset = RESETS_IN.exec(dailyText);
    if (reset !== null) reset_in = reset[1];
    const walletMatch = WALLET.exec(dailyText);
    if (walletMatch !== null) wallet = walletMatch[1];
  }

  let tier: string | null = null;
  for (const row of meteredRows) {
    const found = parseTier(row);
    if (found !== null) {
      tier = found;
      break;
    }
  }

  // The session quota sits unframed just below the header box, so read the
  // leading rows (header/ad/quota) rather than framed rows alone.
  const quotaText =
    framedRows.length > 0
      ? rows.slice(0, QUOTA_ROWS).map((row) => row.text).join(" ").replace(/\s+/g, " ")
      : headerText;
  const quota = SESSION_QUOTA.exec(quotaText);
  const sessions_used = quota === null ? null : Number(quota[1]);
  const sessions_limit = quota === null ? null : Number(quota[2]);
  const sessions_kind = quota === null ? null : /^premium/i.test(quota[3]) ? "premium" : "standard";
  const sessions_reset_in = quota?.[4] ?? null;

  const balance_unavailable = BALANCE_UNAVAILABLE.test(headerText);
  if (source === null && tier === null && quota === null && !balance_unavailable) return null;

  const remaining_minutes = remaining === null ? null : parseAmount(remaining);
  const limit_minutes = limit === null ? null : parseAmount(limit);
  return {
    remaining,
    limit,
    remaining_minutes,
    limit_minutes,
    remaining_hours: remaining_minutes === null ? null : Math.round((remaining_minutes / 60) * 100) / 100,
    limit_hours: limit_minutes === null ? null : Math.round((limit_minutes / 60) * 100) / 100,
    tier,
    reset_in,
    wallet,
    sessions_used,
    sessions_limit,
    sessions_kind,
    sessions_reset_in,
    balance_unavailable,
    source,
  };
}

/** One compact line for a desk/status summary. */
export function formatUsageSummary(usage: FreebuffUsage): string {
  const tier = usage.tier === null ? "" : `${usage.tier} `;
  const hoursPart =
    usage.remaining !== null && usage.limit !== null
      ? `${usage.remaining}/${usage.limit} hours remaining`
      : usage.balance_unavailable
        ? "balance unavailable"
        : "hours unknown";
  const reset = usage.reset_in === null ? "" : ` · resets in ${usage.reset_in}`;
  return `${tier}${hoursPart}${reset}`;
}

/**
 * Collapse sessions that read the same account/tier state into one entry.
 * The pane does not expose an account identifier; sessions with identical
 * readouts are grouped, and consumers that need per-session detail can use
 * the `sessions` array.
 */
export function groupUsageAccounts(
  sessions: ReadonlyArray<{ session_id: string; usage: FreebuffUsage | null }>,
): HoursAccount[] {
  const groups = new Map<string, HoursAccount>();
  for (const session of sessions) {
    const usage = session.usage;
    if (usage === null) continue;
    const key = JSON.stringify([
      usage.tier,
      usage.remaining,
      usage.limit,
      usage.remaining_minutes,
      usage.limit_minutes,
      usage.reset_in,
      usage.wallet,
      usage.sessions_used,
      usage.sessions_limit,
      usage.sessions_kind,
      usage.sessions_reset_in,
      usage.balance_unavailable,
      usage.source,
    ]);
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.session_ids.push(session.session_id);
    } else {
      groups.set(key, { ...usage, session_ids: [session.session_id] });
    }
  }
  return [...groups.values()];
}
