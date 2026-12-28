// Agent of Empires worker: JSON-RPC 2.0 over newline-delimited JSON on stdio.
//
// The host spawns this process, sends one JSON-RPC request per line on stdin,
// and reads one response per line on stdout. The worker also sends its own
// requests (sessions.list) and receives notifications on the same stream, so
// incoming messages are multiplexed: a message with a `method` is a host
// request (answer it), one without is a response to a request we sent (settle
// it, never answer), and one without an id is a notification (ignore).
//
// Every tick the worker reads each freebuff session's own screen, classifies it
// the way the host classifies its built-in agents (blocking question dialog ->
// waiting, error dialog -> error, working status line -> running, otherwise
// parked), and raises or lowers the host's attention flag from that. The flag is
// what the attention order and jump-to-next-attention read, so a session blocked
// on a question surfaces exactly like a native agent's Waiting row -- without a
// text column.

import * as os from "node:os";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { clearUrgent, hookBase, instanceHookDir, writeUrgent } from "./attention.js";
import { blockerPrompt, parsePaneBlocker, type PaneBlocker } from "./dialog.js";
import { allProjectActivities, configDir, latestChat, providerVersion } from "./freebuff.js";
import { buildSnapshot, writeReport, type AgentIntegrationSnapshot, type IntegrationPrompt } from "./integration.js";
import { capturePane, classifyPane } from "./pane.js";
import { consumeReply, deliverySteps, readReply } from "./replies.js";
import { MethodNotFoundError, RpcResponse, errorResponse, resultResponse } from "./rpc.js";
import { sendKeysToPane, type DeliveryOutcome, type KeySender } from "./tmux.js";
import {
  formatUsageSummary,
  groupUsageAccounts,
  parsePaneUsage,
  type HoursAccount,
  type HoursSessionEntry,
} from "./usage.js";

const RUNTIME = "node";

/** Sessions are listed and flagged for this tool only. */
const TOOL = "freebuff";

/** One capture per session per tick; a slower tick keeps the pane load sane. */
const HEARTBEAT_MS = 10_000;

/** How long a raised flag survives without a fresh tick, so a dead worker decays. */
export const FLAG_TTL_MS = 2 * 60_000;

/** Captures in flight at once, so a long session list cannot stall the tick. */
const CAPTURE_CONCURRENCY = 4;

const REQUEST_TIMEOUT_MS = 5_000;
// Outbound ids live in their own range so a host request id can never collide
// with an id this worker is waiting on.
const ID_BASE = 900_000;

export function handle(method: string, _params: Record<string, unknown>): unknown | Promise<unknown> {
  // The host maps a command id to a method; dispatch on the trailing segment so
  // the worker is robust to the host's exact method prefix. A real handler reads
  // `_params` for the request arguments.
  const command = method.split(".").pop();
  if (command === "status") {
    const root = configDir();
    const version = providerVersion(root);
    const activities = allProjectActivities(root);
    const running = activities.filter((activity) => activity.status === "running").length;
    const accounts = groupUsageAccounts([...hoursCache.values()]);
    const readout = accounts.length === 0 ? "" : ` · ${accounts.map(formatUsageSummary).join(" · ")}`;
    return {
      ok: true,
      runtime: RUNTIME,
      message:
        (version === null
          ? "Freebuf worker is running; no Freebuff runtime state found"
          : `Freebuf worker is running · freebuff ${version} · ${running} of ${activities.length} projects active`) + readout,
      provider_version: version,
      projects: activities.length,
      running,
      hours: accounts,
    };
  }
  if (command === "hours") {
    return hoursReadout();
  }
  throw new MethodNotFoundError(method);
}

// --- outbound requests -----------------------------------------------------

type Outbound = (line: string) => void;

let outbound: Outbound = (line) => {
  process.stdout.write(line + "\n");
};

/** Swap the outbound sink; passing null restores writing to stdout. Tests use this. */
export function setOutbound(writer: Outbound | null): void {
  outbound = writer ?? ((line) => process.stdout.write(line + "\n"));
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<number, PendingRequest>();
let requestCounter = 0;

/** Send a request to the host and await its response. */
export function sendRequest(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const id = ID_BASE + ++requestCounter;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`host request timed out: ${method}`));
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    outbound(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

function settleResponse(message: Record<string, unknown>): void {
  const id = message.id;
  if (typeof id !== "number") return;
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  clearTimeout(entry.timer);
  const error = message.error;
  if (error !== null && typeof error === "object") {
    const detail = error as { message?: unknown };
    entry.reject(new Error(typeof detail.message === "string" ? detail.message : "host returned an error"));
  } else {
    entry.resolve(message.result);
  }
}

function rejectAllPending(reason: string): void {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    pending.delete(id);
    entry.reject(new Error(reason));
  }
}

// --- usage readout ---------------------------------------------------------

interface FreebuffTarget {
  id: string;
  title?: string;
  projectPath: string;
}

export interface HoursOptions {
  configRoot?: string;
  /** Pane reader, injectable for tests. Null means the pane is unknown. */
  capture?: (sessionId: string) => Promise<string | null>;
  /** Host sessions.list call, injectable for tests. */
  listSessions?: () => Promise<unknown>;
  now?: number;
}

export interface HoursResult {
  ok: boolean;
  runtime: string;
  provider_version: string | null;
  message: string;
  captured_at: number;
  count: number;
  sessions: HoursSessionEntry[];
  accounts: HoursAccount[];
  error?: string;
}

/** Latest usage parsed from each live freebuff session's pane. */
const hoursCache = new Map<string, HoursSessionEntry>();

function extractFreebuffTargets(sessions: unknown[]): FreebuffTarget[] {
  const targets: FreebuffTarget[] = [];
  for (const session of sessions) {
    if (session === null || typeof session !== "object") continue;
    const row = session as Record<string, unknown>;
    if (row.tool !== TOOL || typeof row.id !== "string") continue;
    const title = typeof row.title === "string" && row.title !== "" ? row.title : undefined;
    targets.push({
      id: row.id,
      projectPath: typeof row.project_path === "string" ? row.project_path : "",
      ...(title === undefined ? {} : { title }),
    });
  }
  return targets;
}

/** Record the usage shown by one captured pane; a screen without a readout clears it. */
function noteUsage(target: FreebuffTarget, pane: string, now: number): HoursSessionEntry | null {
  const usage = parsePaneUsage(pane);
  if (usage === null) {
    hoursCache.delete(target.id);
    return null;
  }
  const entry: HoursSessionEntry = {
    session_id: target.id,
    ...(target.title === undefined ? {} : { title: target.title }),
    usage,
    captured_at: now,
  };
  hoursCache.set(target.id, entry);
  return entry;
}

/**
 * Read the daily-hours readout from each live Freebuff session's pane. The
 * provider call refreshes on demand; the heartbeat refreshes the same cache
 * every tick. Sessions whose pane cannot be read keep the last captured
 * readout (with its original captured_at), or report usage null.
 */
export async function hoursReadout(options: HoursOptions = {}): Promise<HoursResult> {
  const root = options.configRoot ?? configDir();
  const version = providerVersion(root);
  const now = options.now ?? Date.now();
  const capture = options.capture ?? capturePane;
  const listSessions =
    options.listSessions ??
    (() => sendRequest("sessions.list", { exclude: ["archived", "snoozed", "trashed"] }));

  let errorMessage: string | null = null;
  let sessionRows: unknown;
  try {
    const payload = await listSessions();
    sessionRows = (payload as { sessions?: unknown } | null)?.sessions;
    if (!Array.isArray(sessionRows)) {
      errorMessage = `sessions.list returned no session array: ${JSON.stringify(payload)?.slice(0, 200)}`;
    }
  } catch (err) {
    errorMessage = `sessions.list failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!Array.isArray(sessionRows)) {
    const error = errorMessage ?? "sessions.list returned no session array";
    return {
      ok: false,
      runtime: RUNTIME,
      provider_version: version,
      message: `Freebuf hours unavailable: ${error}`,
      error,
      captured_at: now,
      count: 0,
      sessions: [],
      accounts: [],
    };
  }

  const targets = extractFreebuffTargets(sessionRows);
  const liveIds = new Set(targets.map((target) => target.id));
  for (const id of [...hoursCache.keys()]) {
    if (!liveIds.has(id)) hoursCache.delete(id);
  }

  const sessions: HoursSessionEntry[] = [];
  for (let index = 0; index < targets.length; index += CAPTURE_CONCURRENCY) {
    const batch = targets.slice(index, index + CAPTURE_CONCURRENCY);
    const entries = await Promise.all(
      batch.map(async (target): Promise<HoursSessionEntry> => {
        const pane = await capture(target.id);
        if (pane !== null) {
          return (
            noteUsage(target, pane, now) ?? {
              session_id: target.id,
              ...(target.title === undefined ? {} : { title: target.title }),
              usage: null,
              captured_at: null,
            }
          );
        }
        const cached = hoursCache.get(target.id);
        if (cached !== undefined) return cached;
        return {
          session_id: target.id,
          ...(target.title === undefined ? {} : { title: target.title }),
          usage: null,
          captured_at: null,
        };
      }),
    );
    sessions.push(...entries);
  }

  const accounts = groupUsageAccounts(sessions);
  let message: string;
  if (sessions.length === 0) {
    message = "Freebuf hours: no freebuff sessions";
  } else if (accounts.length === 0) {
    message = `Freebuf hours: no hours readout visible in ${sessions.length} freebuff session${sessions.length === 1 ? "" : "s"}`;
  } else {
    message = `Freebuf hours: ${accounts.map(formatUsageSummary).join(" · ")}`;
  }
  return {
    ok: true,
    runtime: RUNTIME,
    provider_version: version,
    message,
    captured_at: now,
    count: sessions.length,
    sessions,
    accounts,
  };
}

// --- line handling ---------------------------------------------------------

export function processLine(line: string): RpcResponse | null | Promise<RpcResponse | null> {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return null;
  }
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    return null; // not a JSON-RPC object: ignore
  }
  const message = request as Record<string, unknown>;
  const id = message.id;
  if (id === undefined || id === null) {
    return null; // a notification: no response
  }
  if (!("method" in message)) {
    // A response to a request this worker sent (sessions.list, ...). Settle it
    // and stay silent: the host would treat any reply as a protocol error.
    settleResponse(message);
    return null;
  }
  try {
    const params = message.params;
    const result = handle(
      String(message.method ?? ""),
      params !== null && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {},
    );
    if (result instanceof Promise) {
      return result.then(
        (value) => resultResponse(id, value),
        (err: unknown) => errorResponse(id, err),
      );
    }
    return resultResponse(id, result);
  } catch (err) {
    return errorResponse(id, err);
  }
}

export async function processLineAsync(line: string): Promise<RpcResponse | null> {
  const response = processLine(line);
  return response instanceof Promise ? await response : response;
}

// --- attention heartbeat ---------------------------------------------------

export interface HeartbeatOptions {
  configRoot?: string;
  hookBase?: string;
  now?: number;
  /** Pane reader, injectable for tests. Null means the pane is unknown. */
  capture?: (sessionId: string) => Promise<string | null>;
  /** Key sender for a quick response, injectable for tests. */
  send?: KeySender;
  /** Effective uid that owns the hook directory, injectable for tests. */
  euid?: number;
}

/**
 * Each session's published prompt and the revision counter that goes with it.
 * The revision changes only when the prompt does, never with the status, which
 * is what the host echoes back in a reply to reject an answer to a prompt that
 * has since changed.
 */
const promptState = new Map<string, { id: string | null; revision: number }>();

/**
 * The reply each session last left in place, so an answer that never gets
 * consumed is noted once instead of on every tick; a new reply is noted again.
 * Keyed by session so the map cannot grow with the replies that pass through.
 */
const reportedReplies = new Map<string, string>();

function noteOncePerReply(sessionId: string, responseId: string, message: string): void {
  if (reportedReplies.get(sessionId) === responseId) return;
  reportedReplies.set(sessionId, responseId);
  note(message);
}

function revisionFor(sessionId: string, prompt: IntegrationPrompt | null): number {
  const id = prompt?.id ?? null;
  const entry = promptState.get(sessionId);
  if (entry === undefined) {
    promptState.set(sessionId, { id, revision: 0 });
    return 0;
  }
  if (entry.id !== id) {
    entry.id = id;
    entry.revision += 1;
  }
  return entry.revision;
}

/**
 * Deliver the user's answer to the dialog this tick published, if the host has
 * written one. The reply is validated against the snapshot first, so an answer
 * to a dialog that has since changed never reaches the pane.
 */
async function answerReply(
  dir: string,
  sessionId: string,
  snapshot: AgentIntegrationSnapshot,
  blocker: PaneBlocker,
  capture: (sessionId: string) => Promise<string | null>,
  send: KeySender,
  euid: number,
): Promise<void> {
  const reply = readReply(dir, snapshot, euid);
  if (reply === null) return;
  const steps = deliverySteps(reply, snapshot, blocker);
  if (steps === null) {
    noteOncePerReply(
      sessionId,
      reply.response_id,
      `reply for ${sessionId} asks for something this dialog does not offer; leaving it alone`,
    );
    return;
  }
  // Resolving the pane is asynchronous and the user may have answered this
  // question in the Freebuff window meanwhile, so the dialog is read again right
  // before the first key rather than trusting the capture this tick started
  // with. A dialog that has moved on gets nothing.
  const stillOpen = async (): Promise<boolean> => {
    const pane = await capture(sessionId);
    return pane !== null && parsePaneBlocker(pane)?.id === blocker.id;
  };
  let outcome: DeliveryOutcome;
  try {
    outcome = await send(sessionId, steps, { confirm: stillOpen });
  } catch (err) {
    note(`reply send failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (outcome === "none") {
    // Nothing reached the pane, so the next tick can try the same file again.
    note(`reply for ${sessionId} could not be delivered`);
    return;
  }
  try {
    consumeReply(dir);
    reportedReplies.delete(sessionId);
  } catch (err) {
    note(`reply cleanup failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (outcome === "partial") {
    // Part of the sequence is already in the pane, so replaying it would press
    // those keys twice; the dialog is left for the user instead.
    noteOncePerReply(
      sessionId,
      reply.response_id,
      `reply for ${sessionId} was only partly delivered; not retrying, answer it in the Freebuff window`,
    );
    return;
  }
  const answer = reply.response.answers[0];
  const chosen = [...(answer?.selected_options ?? []), answer?.custom_input?.trim() ?? ""]
    .filter((part) => part !== "")
    .join(", ");
  note(`${sessionId}: answered "${chosen}"`);
}

/**
 * Classify each freebuff session's screen and set the host's attention flag
 * from it. A session whose pane cannot be read keeps whatever claim it had and
 * lets the expiry retire it, rather than guessing.
 */
export async function heartbeat(options: HeartbeatOptions = {}): Promise<void> {
  const base = options.hookBase ?? hookBase();
  const capture = options.capture ?? capturePane;
  const send = options.send ?? sendKeysToPane;
  const euid = options.euid ?? os.userInfo().uid;
  const root = options.configRoot ?? configDir();
  const now = options.now ?? Date.now();
  const version = providerVersion(root);
  let payload: unknown;
  try {
    payload = await sendRequest("sessions.list", { exclude: ["archived", "snoozed", "trashed"] });
  } catch (err) {
    note(`sessions.list failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const sessions = (payload as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(sessions)) {
    note(`sessions.list returned no session array: ${JSON.stringify(payload)?.slice(0, 200)}`);
    return;
  }
  const targets = extractFreebuffTargets(sessions);
  const liveIds = new Set(targets.map((target) => target.id));
  for (const id of [...hoursCache.keys()]) {
    if (!liveIds.has(id)) hoursCache.delete(id);
  }
  if (!listed) {
    listed = true;
    const tools = sessions
      .slice(0, 5)
      .map((row) => String((row as Record<string, unknown>)?.tool))
      .join(",");
    note(`${targets.length} freebuff of ${sessions.length} listed (tools: ${tools})`);
  }
  for (let index = 0; index < targets.length; index += CAPTURE_CONCURRENCY) {
    const batch = targets.slice(index, index + CAPTURE_CONCURRENCY);
    await Promise.all(
      batch.map(async (target) => {
        const { id, projectPath } = target;
        const pane = await capture(id);
        if (pane === null) {
          note(`pane capture failed for ${id}`); // unknown: leave the claim to decay
          return;
        }
        noteUsage(target, pane, now);
        const dir = instanceHookDir(id, base);
        const state = classifyPane(pane);
        if (seen.get(id) !== state) {
          seen.set(id, state);
          note(`${id}: ${state}`);
        }
        // A blocking dialog becomes the row's quick-response prompt; the same
        // question keeps its id, so the host's answers stay valid until the
        // screen moves on.
        const blocker = state === "waiting" ? parsePaneBlocker(pane) : null;
        const prompt = blocker === null ? null : blockerPrompt(blocker);
        const snapshot = buildSnapshot({
          instanceId: id,
          providerVersion: version ?? "",
          providerSessionId: projectPath === "" ? "" : (latestChat(root, projectPath)?.chatId ?? ""),
          status: state,
          writerPid: process.pid,
          revision: revisionFor(id, prompt),
          prompt,
        });
        try {
          // Both blocking states need the user: a question wants an answer, an
          // error dialog wants a dismissal. Anything else is not blocked on us.
          if (state === "waiting" || state === "error") writeUrgent(dir, now + FLAG_TTL_MS);
          else clearUrgent(dir);
          // The host reads this report as the row's own status and, with a
          // prompt in it, as the dialog the row can answer.
          writeReport(dir, snapshot);
        } catch (err) {
          // Not writable, or the path was squatted: skip this session this tick.
          note(`flag write failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        if (prompt !== null && blocker !== null) await answerReply(dir, id, snapshot, blocker, capture, send, euid);
      }),
    );
  }
}

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let ticking = false;
let announced = false;
let listed = false;
const seen = new Map<string, string>();

/**
 * One line on the worker's stderr, which the host keeps in its worker log.
 * Failures are worth a line; successful ticks are not.
 */
function note(message: string): void {
  process.stderr.write(`freebuf: ${message}\n`);
}

export function startHeartbeat(): void {
  if (heartbeatTimer !== null) return;
  // First tick waits one interval: a one-shot manual run (echo request | node
  // dist/index.js) exits at EOF before ever writing an outbound request.
  heartbeatTimer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void heartbeat()
      .then(() => {
        if (!announced) {
          announced = true;
          note("pane heartbeat running");
        }
      })
      .finally(() => {
        ticking = false;
      });
  }, HEARTBEAT_MS);
}

export function stopHeartbeat(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  rejectAllPending("worker shutting down");
}

export function main(): void {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed === "") {
      return;
    }
    void processLineAsync(trimmed).then((response) => {
      if (response !== null) {
        process.stdout.write(JSON.stringify(response) + "\n");
      }
    });
  });
  // stdin EOF is the host saying goodbye: stop timers so the process can exit.
  rl.on("close", () => {
    stopHeartbeat();
  });
  startHeartbeat();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
