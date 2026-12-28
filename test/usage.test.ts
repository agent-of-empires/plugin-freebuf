import { describe, expect, it } from "vitest";
import { formatUsageSummary, groupUsageAccounts, parsePaneUsage } from "../src/usage";

const HEADER_PANE = [
  "  ███████╗██████╗ ███████╗███████╗██████╗ ██╗   ██╗███████╗███████╗",
  "  ██╔════╝██╔══██╗██╔════╝██╔════╝██╔══██╗██║   ██║██╔════╝██╔════╝",
  "  █████╗  ██████╔╝█████╗  █████╗  ██████╔╝██║   ██║█████╗  █████╗",
  "  ██╔══╝  ██╔══██╗██╔══╝  ██╔══╝  ██╔══██╗██║   ██║██╔══╝  ██╔══╝",
  "  ██║     ██║  ██║███████╗███████╗██████╔╝╚██████╔╝███████╗██║",
  "  ╚═╝     ╚═╝  ╚═╝╚══════╝╚══════╝╚═════╝  ╚═════╝ ╚══════╝╚═╝",
  "┌──────────────────────────────────────────────────────────────────┐",
  "│ 5:00/5:00 hours remaining                                        │",
  "│ Starter plan                                                     │",
  "│ 0 of 5 premium sessions used · resets in 2h 3m                   │",
  "└──────────────────────────────────────────────────────────────────┘",
].join("\n");

describe("Freebuff usage readout", () => {
  it("reads the current session header's hours, tier, and session quota", () => {
    expect(parsePaneUsage(HEADER_PANE)).toEqual({
      remaining: "5:00",
      limit: "5:00",
      remaining_minutes: 300,
      limit_minutes: 300,
      remaining_hours: 5,
      limit_hours: 5,
      tier: "Starter",
      reset_in: null,
      wallet: null,
      sessions_used: 0,
      sessions_limit: 5,
      sessions_kind: "premium",
      sessions_reset_in: "2h 3m",
      balance_unavailable: false,
      source: "hours_remaining",
    });
  });

  it("reads the limited-access header with a draining balance and note", () => {
    const pane = [
      "┌────────────────────────────────────────────────────────────┐",
      "│ Session active                                             │",
      "│ 4:13/5:00 hours remaining                                  │",
      "│ The accounts on this device share one daily allowance.     │",
      "└────────────────────────────────────────────────────────────┘",
    ].join("\n");
    expect(parsePaneUsage(pane)).toMatchObject({
      remaining: "4:13",
      limit: "5:00",
      remaining_minutes: 253,
      limit_minutes: 300,
      remaining_hours: 4.22,
      limit_hours: 5,
      tier: null,
      balance_unavailable: false,
      source: "hours_remaining",
    });
  });

  it("reads a wrapped hours line inside the header box", () => {
    const pane = ["┌───────────────────┐", "│ 30:00/30:00 hours │", "│ remaining         │", "└───────────────────┘"].join(
      "\n",
    );
    expect(parsePaneUsage(pane)).toMatchObject({
      remaining: "30:00",
      limit: "30:00",
      remaining_minutes: 1800,
      limit_minutes: 1800,
      source: "hours_remaining",
    });
  });

  it("reads the model picker's hours daily line with reset and wallet", () => {
    const pane = [
      "│ STARTER · 49:30/50:00 hours daily · resets in 4h 12m · 4 hours in wallet │",
    ].join("\n");
    expect(parsePaneUsage(pane)).toMatchObject({
      remaining: "49:30",
      limit: "50:00",
      remaining_minutes: 2970,
      limit_minutes: 3000,
      remaining_hours: 49.5,
      limit_hours: 50,
      tier: "Starter",
      reset_in: "4h 12m",
      wallet: "4 hours",
      source: "hours_daily",
    });
  });

  it("accepts plain whole-hour figures from older builds", () => {
    expect(parsePaneUsage("│ 5/30 hours remaining │")).toMatchObject({
      remaining: "5",
      limit: "30",
      remaining_minutes: 300,
      limit_minutes: 1800,
      source: "hours_remaining",
    });
  });

  it("reads the account header's free-tier line and balance state", () => {
    expect(parsePaneUsage("│ FREE · today 1 of 4 · week 2 of 14 · month 5 of 40 │")).toMatchObject({
      tier: "Free",
      remaining: null,
      source: null,
    });
    expect(parsePaneUsage("│ Balance temporarily unavailable. │\n│ Plus plan                         │")).toMatchObject({
      tier: "Plus",
      balance_unavailable: true,
      remaining: null,
      source: null,
    });
  });

  it("ignores unframed transcript usage quotations even within the leading rows", () => {
    const header = HEADER_PANE.split("\n");
    const quoted = "  quoting 1:00/30:00 hours remaining";
    expect(parsePaneUsage([...header, quoted].join("\n"))?.remaining).toBe("5:00");
    // An unframed transcript quote in the leading rows, with no framed meter.
    const transcript = [
      "  transcript row 0",
      quoted,
      ...Array.from({ length: 20 }, (_, index) => `  transcript row ${index + 2}`),
    ];
    expect(parsePaneUsage(transcript.join("\n"))).toBeNull();
    // A short bare snippet with no border still parses as a fallback.
    expect(parsePaneUsage("5/30 hours remaining")).toMatchObject({ remaining: "5", limit: "30" });
  });

  it("returns null for a pane with no usage, tier, quota, or balance line", () => {
    expect(parsePaneUsage(" working... 1m 2s ■ Esc\n ❯ Enter a coding task")).toBeNull();
  });

  it("groups identical account readouts and keeps different tiers apart", () => {
    const starter = parsePaneUsage(HEADER_PANE)!;
    const plus = parsePaneUsage(HEADER_PANE.replace("Starter plan", "Plus plan"))!;
    const accounts = groupUsageAccounts([
      { session_id: "a", usage: starter },
      { session_id: "b", usage: plus },
      { session_id: "c", usage: null },
      { session_id: "d", usage: starter },
    ]);
    expect(accounts).toHaveLength(2);
    expect(accounts[0]).toMatchObject({ tier: "Starter", session_ids: ["a", "d"] });
    expect(accounts[1]).toMatchObject({ tier: "Plus", session_ids: ["b"] });
    expect(formatUsageSummary(starter)).toBe("Starter 5:00/5:00 hours remaining");
    expect(formatUsageSummary({ ...starter, reset_in: "2h 3m" })).toBe(
      "Starter 5:00/5:00 hours remaining · resets in 2h 3m",
    );
  });
});
