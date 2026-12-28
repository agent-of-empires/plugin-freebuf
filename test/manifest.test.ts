import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Minimal, dependency-free TOML reader covering exactly the constructs the
 * shipped manifest uses: comments, bare keys, basic strings, integers,
 * booleans, inline arrays, `[table]` headers, and `[[array.of.tables]]`
 * headers. Root package.json has no TOML dependency, and none is added.
 */
type Value = string | number | boolean | Value[];
type Table = Record<string, Value>;

interface Manifest {
  root: Table;
  /** Sections in file order: `[name]` and `[[name]]` both append one table. */
  sections: Record<string, Table[]>;
}

const MANIFEST_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "aoe-plugin.toml");

function stripComment(line: string): string {
  let inString = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "#") return line.slice(0, i);
  }
  return line;
}

function parseString(text: string, line: number): string {
  if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2) {
    throw new Error(`line ${line}: expected a basic string, got: ${text}`);
  }
  return text.slice(1, -1).replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_match, escaped: string) => {
    switch (escaped[0]) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "u":
        return String.fromCharCode(Number.parseInt(escaped.slice(1), 16));
      default:
        return escaped;
    }
  });
}

/** Split on top-level commas, ignoring commas inside quotes or nested brackets. */
function splitArray(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.filter((part) => part.trim() !== "");
}

function parseValue(raw: string, line: number): Value {
  const text = raw.trim();
  if (text.startsWith('"')) return parseString(text, line);
  if (text.startsWith("[")) {
    if (!text.endsWith("]")) throw new Error(`line ${line}: unterminated array: ${text}`);
    return splitArray(text.slice(1, -1)).map((part) => parseValue(part, line));
  }
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+$/.test(text)) return Number.parseInt(text, 10);
  throw new Error(`line ${line}: unsupported value: ${text}`);
}

function parseToml(source: string): Manifest {
  const manifest: Manifest = { root: {}, sections: {} };
  let current: Table = manifest.root;

  source.split(/\r?\n/).forEach((rawLine, index) => {
    const line = stripComment(rawLine).trim();
    if (line === "") return;

    const header = line.match(/^\[\[?([^\]]+)\]\]?$/);
    if (header) {
      const table: Table = {};
      (manifest.sections[header[1].trim()] ??= []).push(table);
      current = table;
      return;
    }

    const pair = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!pair) throw new Error(`line ${index + 1}: cannot parse: ${rawLine}`);
    current[pair[1]] = parseValue(pair[2], index + 1);
  });

  return manifest;
}

describe("aoe-plugin.toml", () => {
  const manifest = parseToml(readFileSync(MANIFEST_PATH, "utf8"));

  /** The declared `launch.ready_markers`, as the host reads them. */
  const markers = (): Value[] =>
    (manifest.sections["agent_integrations.launch"] ?? []).flatMap(
      (launch) => (launch.ready_markers as Value[] | undefined) ?? [],
    );

  /** The declared `launch.blocked_markers`, as the host reads them. */
  const blocked = (): Value[] =>
    (manifest.sections["agent_integrations.launch"] ?? []).flatMap(
      (launch) => (launch.blocked_markers as Value[] | undefined) ?? [],
    );

  it("declares the api_version that carries the agent-integration contract", () => {
    // 19 adds [[agent_integrations]] and the session.integration capability;
    // 22 adds launch.send_keys_enter_delay_ms; 31 adds launch.ready_markers;
    // 36 adds launch.blocked_markers. The host parses this strictly, so a host
    // that does not know 36 rejects the manifest rather than installing one
    // whose send timing or markers it would silently drop.
    expect(manifest.root.api_version).toBe(36);
  });

  it("declares the freebuff integration the worker publishes status and replies for", () => {
    const integrations = manifest.sections.agent_integrations ?? [];
    expect(integrations).toHaveLength(1);
    expect(integrations[0].tool).toBe("freebuff");
    expect(integrations[0].command).toBe("freebuff");
    expect(integrations[0].provider_versions).toEqual([">=0.2.36, <1.0.0"]);
    // Quick responses: the worker publishes the dialog's prompt and applies the
    // host's answer with the dialog's own keypresses, so it owns replies.
    expect(integrations[0].replies).toBe(true);
  });

  it("declares the Enter delay under the integration's launch table", () => {
    const integrations = manifest.sections.agent_integrations ?? [];
    const launch = manifest.sections["agent_integrations.launch"] ?? [];
    // The host reads the pause from `launch`; declaring it on the integration
    // itself is an unknown field the host rejects. Declared in the manifest so
    // every install drives Freebuff the same way, with no user config.
    expect(integrations[0].send_keys_enter_delay_ms).toBeUndefined();
    expect(launch).toHaveLength(1);
    expect(launch[0].send_keys_enter_delay_ms).toBe(150);
  });

  it("pins the host line that parses this schema", () => {
    // The floor is the first release whose API_VERSION is at least 36, so it is
    // the lowest host that parses this manifest: 1.27.0 parses 35 and 1.28.0
    // parses 38. An earlier host would reject the manifest outright, so the
    // floor must not admit one. A nightly is matched as the stable release it
    // builds on (1.28.1-nightly.YYYYMMDD reads as 1.28.0), which is why the
    // floor has to be a stable release that ships 36.
    expect(manifest.root.aoe_version).toBe(">=1.28.0, <2.0.0");
  });

  it("declares the ready markers that let the host type a first task", () => {
    // Without a marker the host refuses to type into the session at all, which
    // is what left a suggested session launched with its task dropped.
    const launch = manifest.sections["agent_integrations.launch"] ?? [];
    expect(launch).toHaveLength(1);
    expect(launch[0].ready_markers).toEqual([
      "Add to the current task",
      "Enter a coding task or / for commands",
    ]);
  });

  it("declares blocked markers that match every limit card the worker reads as waiting", () => {
    // A limit or credits card is drawn with the composer still on screen, so a
    // ready marker alone lets the host type the first task into the card. The
    // host checks blocked markers first and refuses with `agent_blocked`.
    const cards = [
      "│ Your concurrent-session limit across CLI and Desktop is      │",
      "│ Limited access without a subscription allows one session     │",
      "│ Your paid session is in use elsewhere. Take over to move it  │",
      "│ Out of credits                   │\n│ Press Enter to buy more credits  │",
      "│ 5 hour limit reached   │",
      "│ 5-hour limit reached   │",
      "│ Weekly limit reached   │",
      "│ Subscription limit reached   │",
    ];
    for (const card of cards) {
      expect(
        blocked().some((marker) => card.toLowerCase().includes(String(marker).toLowerCase())),
      ).toBe(true);
    }
  });

  it("does not let transcript text above a ready composer match a blocked marker", () => {
    // The host checks blocked markers against the whole visible screen before
    // it looks for the composer, so a bare `limit reached` or `Out of credits`
    // refuses a ready composer whose output merely mentions one of them.
    const transcript = [
      "API rate limit reached, retried successfully",
      "Out of credits: none used this turn",
    ];
    for (const line of transcript) {
      expect(
        blocked().some((marker) => line.toLowerCase().includes(String(marker).toLowerCase())),
      ).toBe(false);
    }
  });

  it("declares blocked markers the host will accept", () => {
    // Same cap and validation as the ready markers: at most 16, each non-empty,
    // at most 128 characters, and no control or Unicode format character.
    for (const marker of blocked()) {
      expect(typeof marker).toBe("string");
      expect(String(marker).trim()).not.toBe("");
      expect([...String(marker)].length).toBeLessThanOrEqual(128);
      // eslint-disable-next-line no-control-regex -- the host rejects these bytes
      expect(String(marker)).not.toMatch(/[\u0000-\u001f\u007f-\u009f\p{Cf}]/u);
    }
    expect(blocked().length).toBeLessThanOrEqual(16);
  });

  it("declares ready markers the host will accept", () => {
    // The host caps a declaration at 16 markers and validates each one: a
    // trimmed-empty string, more than 128 characters, or a control or Unicode
    // format character makes the whole manifest invalid. The cap counts
    // characters, so it is compared in code points, not UTF-16 units.
    for (const marker of markers()) {
      expect(typeof marker).toBe("string");
      expect(String(marker).trim()).not.toBe("");
      expect([...String(marker)].length).toBeLessThanOrEqual(128);
      // eslint-disable-next-line no-control-regex -- the host rejects these bytes
      expect(String(marker)).not.toMatch(/[\u0000-\u001f\u007f-\u009f\p{Cf}]/u);
    }
    expect(markers().length).toBeLessThanOrEqual(16);
  });

  it("matches the composer the worker already classifies as the input box", () => {
    // The markers have to be text Freebuff actually draws, or the host never
    // types. These are the captured composer rows the pane classifier reads
    // (test/pane.test.ts): the current boxed composer, the boxed composer since
    // 0.2.36, and the unboxed one before it. Matching is case-insensitive
    // substring, so the legacy marker serves both old boxed and unboxed shapes,
    // and markers are the placeholder rather than the `▍`/`❯` glyph because
    // the glyph also opens every prompt the transcript echoes.
    const composers = [
      "│  ▍Enter a coding task or / for commands                                           │",
      "│  ▍Add to the current task (/ for commands)                                            │",
      " ❯ Add to the current task",
    ];
    for (const composer of composers) {
      expect(
        markers().some((marker) => composer.toLowerCase().includes(String(marker).toLowerCase())),
      ).toBe(true);
    }
  });

  it("declares the capabilities its worker uses and nothing else", () => {
    // session.read lists sessions; process.spawn captures each pane;
    // fs.read reads Freebuff's own state; fs.write raises the attention flag;
    // session.integration publishes that classification as the row's status.
    expect(manifest.root.capabilities).toEqual([
      "runtime.worker",
      "session.read",
      "fs.read",
      "fs.write",
      "process.spawn",
      "session.integration",
    ]);
  });

  it("declares the hours provider call the desk reads remaining hours through", () => {
    const calls = manifest.sections.provider_calls ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe("hours");
    expect(calls[0].timeout_ms).toBe(15000);
  });

  it("asks for no row-column, since attention is carried by the host's flag", () => {
    const slots = (manifest.sections.ui ?? []).map((entry) => entry.slot);
    expect(slots).not.toContain("row-column");
    expect(slots).toContain("pane");
  });

  it("stays in a namespace a community install may claim", () => {
    // aoe.* and agent-of-empires.* are reserved for bundled/featured plugins.
    expect(manifest.root.id).toBe("agent-of-empires.aoe-freebuf");
  });
});
