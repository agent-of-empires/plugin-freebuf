import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hoursReadout, processLine, processLineAsync, setOutbound } from "../src/index";

const cleanups: string[] = [];
const originalConfigDir = process.env.FREEBUFF_CONFIG_DIR;

function tempConfig(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "freebuff-hours-"));
  cleanups.push(dir);
  mkdirSync(path.join(dir, "projects"), { recursive: true });
  writeFileSync(path.join(dir, "freebuff-metadata.json"), JSON.stringify({ version: "0.2.39" }));
  return dir;
}

const USAGE_PANE = [
  "┌──────────────────────────────────────────────────────────────┐",
  "│ 5:00/5:00 hours remaining                                    │",
  "│ Starter plan                                                 │",
  "│ 0 of 5 premium sessions used · resets in 2h 3m               │",
  "└──────────────────────────────────────────────────────────────┘",
].join("\n");

afterEach(() => {
  setOutbound(null);
  if (originalConfigDir === undefined) delete process.env.FREEBUFF_CONFIG_DIR;
  else process.env.FREEBUFF_CONFIG_DIR = originalConfigDir;
  while (cleanups.length > 0) rmSync(cleanups.pop() as string, { recursive: true, force: true });
});

describe("Freebuff hours provider call", () => {
  it("reads live session panes, groups them per account/tier, and feeds status", async () => {
    const root = tempConfig();
    const listSessions = async () => ({
      sessions: [
        { id: "hours-s1", tool: "freebuff", title: "Build task" },
        { id: "hours-s2", tool: "freebuff", title: "Review task" },
        { id: "hours-other", tool: "claude" },
      ],
    });
    const capture = async (id: string) => (id === "hours-other" ? null : USAGE_PANE);

    const result = await hoursReadout({ configRoot: root, listSessions, capture, now: 1_700_000_000_000 });
    expect(result.ok).toBe(true);
    expect(result.provider_version).toBe("0.2.39");
    expect(result.count).toBe(2);
    expect(result.sessions).toEqual([
      {
        session_id: "hours-s1",
        title: "Build task",
        usage: expect.objectContaining({
          remaining: "5:00",
          limit: "5:00",
          tier: "Starter",
          sessions_used: 0,
          sessions_limit: 5,
        }),
        captured_at: 1_700_000_000_000,
      },
      {
        session_id: "hours-s2",
        title: "Review task",
        usage: expect.objectContaining({ remaining: "5:00", limit: "5:00", tier: "Starter" }),
        captured_at: 1_700_000_000_000,
      },
    ]);
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({
      tier: "Starter",
      remaining: "5:00",
      limit: "5:00",
      session_ids: ["hours-s1", "hours-s2"],
    });
    expect(result.message).toBe("Freebuf hours: Starter 5:00/5:00 hours remaining");

    process.env.FREEBUFF_CONFIG_DIR = root;
    const status = await processLineAsync(
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "aoe-freebuf.status", params: {} }),
    );
    const statusResult = status?.result;
    expect(statusResult).toMatchObject({
      ok: true,
      provider_version: "0.2.39",
      hours: [{ tier: "Starter", remaining: "5:00", session_ids: ["hours-s1", "hours-s2"] }],
    });
    if (statusResult === null || typeof statusResult !== "object" || !("message" in statusResult)) {
      throw new Error("status result did not include a message");
    }
    expect(statusResult.message).toContain("Starter 5:00/5:00 hours remaining");
  });

  it("keeps the last readout when a later pane capture fails", async () => {
    const root = tempConfig();
    const sessions = [{ id: "hours-stale", tool: "freebuff" }];
    const first = await hoursReadout({
      configRoot: root,
      listSessions: async () => ({ sessions }),
      capture: async () => USAGE_PANE,
      now: 1_000,
    });
    expect(first.sessions[0].captured_at).toBe(1_000);

    const second = await hoursReadout({
      configRoot: root,
      listSessions: async () => ({ sessions }),
      capture: async () => null,
      now: 2_000,
    });
    expect(second.ok).toBe(true);
    expect(second.sessions[0]).toMatchObject({
      session_id: "hours-stale",
      captured_at: 1_000,
      usage: { remaining: "5:00", tier: "Starter" },
    });
    expect(second.accounts).toHaveLength(1);
  });

  it("reports sessions whose pane shows no hours instead of inventing a balance", async () => {
    const root = tempConfig();
    const result = await hoursReadout({
      configRoot: root,
      listSessions: async () => ({ sessions: [{ id: "hours-blank", tool: "freebuff" }] }),
      capture: async () => " working... 1m ■ Esc\n ❯ Enter a coding task",
      now: 500,
    });
    expect(result.ok).toBe(true);
    expect(result.sessions[0]).toMatchObject({ session_id: "hours-blank", usage: null, captured_at: null });
    expect(result.accounts).toEqual([]);
    expect(result.message).toContain("no hours readout visible");
  });

  it("succeeds with an empty list when no freebuff session is live", async () => {
    const root = tempConfig();
    const result = await hoursReadout({
      configRoot: root,
      listSessions: async () => ({ sessions: [{ id: "not-ours", tool: "omp" }] }),
      capture: async () => USAGE_PANE,
    });
    expect(result).toMatchObject({ ok: true, count: 0, sessions: [], accounts: [] });
    expect(result.message).toBe("Freebuf hours: no freebuff sessions");
  });

  it("reports a sessions.list failure as an error result", async () => {
    const root = tempConfig();
    const result = await hoursReadout({
      configRoot: root,
      listSessions: async () => {
        throw new Error("host offline");
      },
    });
    expect(result).toMatchObject({ ok: false, count: 0, sessions: [], accounts: [] });
    expect(result.error).toContain("sessions.list failed: host offline");
    expect(result.message).toContain("Freebuf hours unavailable");
  });

  it("answers the provider.hours JSON-RPC method asynchronously with the host request id", async () => {
    const root = tempConfig();
    process.env.FREEBUFF_CONFIG_DIR = root;
    const sent: string[] = [];
    setOutbound((line) => sent.push(line));

    const pending = processLine(
      JSON.stringify({ jsonrpc: "2.0", id: "h-1", method: "provider.hours", params: {} }),
    );
    expect(pending).toBeInstanceOf(Promise);
    expect(sent).toHaveLength(1);
    const request = JSON.parse(sent[0]) as { id: number; method: string; params: unknown };
    expect(request.method).toBe("sessions.list");
    expect(request.params).toEqual({ exclude: ["archived", "snoozed", "trashed"] });

    processLine(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { sessions: [] } }));
    const response = await pending;
    expect(response).toMatchObject({
      jsonrpc: "2.0",
      id: "h-1",
      result: { ok: true, provider_version: "0.2.39", count: 0, sessions: [], accounts: [] },
    });
  });
});
