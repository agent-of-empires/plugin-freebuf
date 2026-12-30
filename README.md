# Freebuf

An Agent of Empires plugin for the FreeBuff coding agent.

An [Agent of Empires](https://github.com/agent-of-empires/agent-of-empires)
plugin. It contributes a `status` command, one setting, a `pane` UI slot, and a
worker that speaks JSON-RPC 2.0 over newline-delimited JSON on stdio.

## Session attention

Every 10 s, for each session whose tool is `freebuff`, the worker captures that
session's pane with `aoe session capture` and classifies it the way the host
classifies its built-in agents:

| Pane | Class | Flag |
|---|---|---|
| question dialog: caption `Some questions for you`, `Do you want to proceed`, `concurrent session limit` | waiting | raised |
| failed-hour box: `Enter: retry  Esc: back to draft` | waiting | raised |
| bottom-most limit or credits panel (see below) | waiting | raised |
| inline prompt at the composer: `(y/n)`, `Do you want to…`, the session limit | waiting | raised |
| error dialog: caption says error/failed | error | raised |
| `working...` or `thinking...` with `■ Esc` above the composer | running | lowered |
| the input prompt and its footer, nothing else | idle | lowered |
| capture failed (no pane, CLI missing, timeout) | unknown | left alone, so it expires |

A blocking dialog is checked first, because Freebuff draws it over a turn that
is still open. It is found structurally, and only its *caption* decides: a
boxed panel with `Close ✕` under its captioned border, with no composer drawn
below it (a dialog replaces the composer; output the session printed does not).
So a session that merely talks about, quotes, or prints a dialog stays
`running`/`idle`, because a dialog the session quotes or prints is not read as
one, and a question is never reported as an error. A confirmation asked outside a
dialog, like `(y/n)`, or the modal Freebuff draws once the account is over its
concurrent-session limit, counts only in the rows just above the composer,
where the question is put to the user; the same modal drawn as a box with
`Close ✕` is decided by its caption like any other dialog, so either way the
session is `waiting`. The flag is the file the host reads for any session,
plugin-declared or not: `/tmp/aoe-hooks-<euid>/<session id>/attention.json` with
`{"urgent": true, "urgent_expires_at": <epoch secs>}`, `0600` in a `0700`
directory, refreshed each tick while the dialog is up and decaying two minutes
after the last write. That is what the TUI's jump-to-next-attention and the web
sidebar's Attention sort read: urgent rows float above non-urgent peers within
their status tier.

Freebuff can also replace the composer with a bottom-most panel that holds no
composer under it. The worker reads three such cards as `waiting`:

- the square concurrent-session box with `Your concurrent-session limit across
  CLI and Desktop is reached. Take over to stop another session and use its slot
  here.` and `Enter: take over  Esc: back to draft`;
- the out-of-credits card with `Out of credits` and `Press Enter to buy more
  credits`;
- a subscription card with `5 hour limit reached`, `Weekly limit reached`, or
  `Subscription limit reached`, together with its reset copy.

The panel must be a complete box with no composer below it. A session that
prints, quotes, or describes the same words leaves its composer below, so that
text stays scrollback and does not hold the slot. These panels are read for
status only: the worker never answers `Take over` or buys credits, so those
actions stay in the Freebuff window.

Nothing decorative is written: no row column, no tooltip, no reason string. The
host's own status field is out of reach pre-19 — released hosts read a plugin's
`status` hook file only for agents whose detection manifest declares a hook
rule, which a plugin-declared agent has none of (verified against aoe 1.21.0:
the file is ignored and the row stays `Idle`). The flag is the attention signal
that does work today.

### Row status (api_version 36)

Agent of Empires' first-class route sets the row's own status: the shipped
manifest declares `api_version = 36` with an `[[agent_integrations]]` entry, the
`session.integration` capability, and `send_keys_enter_delay_ms = 150`, the pause
the host leaves between typing a message and pressing `Enter` (Freebuff's
composer reads a burst as a paste and drops an `Enter` inside that window). The
worker writes
`AgentIntegrationSnapshot` reports into the session's hook directory
(`integration-agent-of-empires.aoe-freebuf.json`). The host reads those to override
the row's status and to expose Freebuff in `aoe agents`, the agent picker, and
`session.default_tool`.

That schema version is also the install floor. The host parses manifests
strictly and rejects one whose schema version it does not know, so
`aoe_version` is `>=1.28.0, <2.0.0`: 1.28.0 is the first stable release that
parses API 36 (1.27.0 parses 35), and an earlier host refuses this manifest
rather than installing one whose send timing or markers it would silently drop.
A nightly reports the stable release it builds on (`1.28.1-nightly.YYYYMMDD` is
matched as `1.28.0`), so the floor cannot be a nightly. A host on 1.27.x stays
on the last release it can parse.
`src/integration.ts` writes the report from the same pane classification as the
attention flag, every tick; the attention flag still works on its own, so a
session stays visible in the attention order either way.

### Starting a session with its first task

A suggested session, or `aoe add --tool freebuff --prompt "<task>"`, is created
with a first task that the host types into the pane. Typing needs a readiness signal —
stable output cannot tell an input box from a dialog — so the manifest declares
it:

```toml
[agent_integrations.launch]
ready_markers = ["Add to the current task", "Enter a coding task or / for commands"]
```

The markers are case-insensitive substrings of the pane (up to 16 of them, each
at most 128 characters), and any one match means the input box is up. Current
Freebuff draws `▍Enter a coding task or / for commands` in its empty boxed
composer. Older builds draw `▍Add to the current task (/ for commands)` since
0.2.36, and `❯ Add to the current task` before that, so declaring every shape
lets one plugin build type into both. The prompt glyph is not a marker: `❯` also
opens every prompt the transcript echoes, and a marker matching scrollback would
tell the host a box is up while a dialog is what is actually on screen. The
placeholder is drawn only while the composer is empty, which is the state of a
freshly launched session; a session already holding a draft stays untyped rather
than having the user's unsent text talked over.

Declaring no marker keeps the old behavior: the host refuses to type, and a
suggested session launches with `initial_prompt_error` and its task dropped.

Ready markers are OR'd, so they cannot say "the box is up unless it is blocked".
Freebuff draws its concurrent-session limit, out-of-credits and subscription-limit
cards with the composer still on screen, and each one swallows what is typed at
it. API 36 adds the other half of the contract:

```toml
blocked_markers = ["concurrent-session limit across CLI and Desktop", "Press Enter to buy more credits", "5 hour limit reached", "5-hour limit reached", "Weekly limit reached", "Subscription limit reached"]
```

The host checks these against the whole visible screen before the ready markers. A
match means the screen is a dialog rather than an input box, so the host types
nothing and answers `agent_blocked`; the task is refused, not dropped into the
card. The worker marks the same cards `waiting`. Each marker is a full card
phrase, long enough that ordinary transcript text does not match it: a bare
`limit reached` or `Out of credits` also matches output above a ready composer
(such as `API rate limit reached, retried successfully`), so the out-of-credits
card is matched by its `Press Enter to buy more credits` action instead. A panel
left in the scrollback can still refuse a start — recoverable, unlike a task
typed into a dialog.

This is not ACP, and not a launch argument: the task arrives as keystrokes into
Freebuff's own composer, which is the only channel a plugin-declared tool has
today. A `freebuff --prompt` (or an instruction template the host fills into
`command`) would move it onto the launch line, and issue #8 tracks that.

### Quick responses in the terminal session list

When the blocker is a question, the session row can answer it: the worker
publishes the dialog's own prompt and the manifest opts into provider-native
replies (`replies = true`). Select the Freebuff session, press `a`, pick an
option, and the answer reaches the TUI.

| Step | Who | What |
|---|---|---|
| 1 | worker | parses `Some questions for you` off the pane: the expanded question, its `○`/`☐` option labels, whether it takes several, whether it offers a `Custom` typed answer, and whether it is the form's last question |
| 2 | worker | reports `prompt` as `{ kind: "question", id, title, questions }` (`multi: true` for a multi-select question) with `reply_keys: ["F12"]` and a `revision` that changes only when the prompt does |
| 3 | host | shows the question, validates the answer against the prompt, writes `integration-agent-of-empires.aoe-freebuf.reply.json` into the hook directory, then sends the wake key into the pane |
| 4 | worker | on its next tick, validates that reply against the report it published, replays the answer as the dialog's own keypresses through `tmux send-keys`, and removes the reply file |

Freebuff's failed-hour box is answered the same way: when the hourly session
could not be bought or started, the box drawn in place of the composer
explains the refusal and offers `Enter: retry`. The worker publishes it as a
question whose one option is `Retry`, and the answer is that box's own key, a
plain `Enter` — it has no list to navigate. The box's other states are left to
the Freebuff window: a message held behind a running turn
(`Enter: change model`), a confirmation (`Enter: confirm and send`), a takeover
(`Enter: take over`), and the box's Escape, which puts the held message back in
the draft. Only the box's last body row decides, and only while the box is the
bottom-most thing on screen, so a box the session prints is not read as one.

Every question shape is delivered, because the dialog's own key semantics are
replayed rather than guessed:

| Question | Sent |
|---|---|
| every reply | `Up`, `Down`, `Left`, `Down` first: `Up` leaves Submit (where the form sits between being answered and being submitted) or steps the focus up a row, `Down` undoes a step back to the previous question, and `Left`/`Down` collapse and re-expand the open question, which puts the focus back on its first option, so the counts below hold wherever the focus was |
| single choice | `Down` × option index, then `Enter`, which selects and advances |
| multi choice | `Down`/`Enter` on every option whose checked state differs from the answer (Enter toggles and stays put), then `Tab` (Submit) on the form's last question |
| typed answer | `Down` to the trailing `Custom` row, `Enter` to open its text field, the text itself, `Enter` to end it, then submit |
| last question in the form | one more `Enter` submits (a single choice already leaves Submit focused; a multi choice needs the `Tab` first) |
| failed-hour box | `Enter`, which retries the hourly session |

Only one question is expanded at a time, so a multi-question form is answered
one prompt at a time: each tick publishes the question currently on screen, and
the form submits itself once the last one is answered.

What it will not do: approve anything automatically, or send anything the
dialog does not offer: a miss, a stale reply, a reply naming an option that is
not on screen, or a failed `tmux send-keys` just leaves the prompt to the
Freebuff window, exactly as before. The bottom-most takeover and buy-credits
panels are not published as questions at all: they only hold the in-flight slot. A reply that arrives after the dialog
changed, or from another uid/mode/pid, is dropped rather than delivered, and the
dialog is read a second time immediately before the first key, since resolving
the pane is slower than the window in which the question can be answered by
hand. A sequence that only partly reached the pane is not retried: the reply is
discarded rather than replayed, because pressing the keys that already landed
again would toggle an option back or type the answer twice.

Limits worth knowing: a stopped session has no tmux pane to send to (`aoe
session start` it first), and the wake key `F12` lands in the TUI unbound: the
worker reads the answer from the reply file, not from the keypress.

## Structured view

Not supported, by decision. A structured session is an ACP session, and
Freebuff has no ACP server; driving the TUI to fake one is what the Freebuff
terms of service forbid and what the backend refuses as a third-party client.
The plugin stays in terminal view until an official `freebuff --acp` ships. See
[docs/structured-sessions.md](docs/structured-sessions.md) for the terms, the
allowed paths, and the gate a release has to pass.

## Status command

`Freebuf: status` answers with the installed runtime version and how many of
Freebuff's projects are active right now:

```json
{"ok": true, "runtime": "node", "message": "Freebuf worker is running · freebuff 0.2.35 · 1 of 2 projects active",
 "provider_version": "0.2.35", "projects": 2, "running": 1}
```

## Install into Agent of Empires

```bash
# from a local checkout
aoe plugin install ./aoe-freebuf

# or from GitHub once published
aoe plugin install gh:your-org/aoe-freebuf
```

The host runs the manifest's `[[runtime.build]]` steps at install time and then
launches the plugin-relative worker entrypoint under `.aoe-build/`. Manage the
plugin from the TUI, the web dashboard, or `aoe plugin {enable,disable,update}`.

## Layout

```
aoe-plugin.toml        the manifest (api_version 36, integration, settings, ui, runtime)
package.json           build + dev tooling (tsc, eslint, vitest)
tsconfig.json
src/
  index.ts             the JSON-RPC worker loop, RPC multiplexing, attention heartbeat
  rpc.ts               response builders
  freebuff.ts          reads Freebuff's local state for the status command
  pane.ts              captures a session pane and classifies its screen
  dialog.ts            parses the blocking question modal into a prompt
  replies.ts           validates the host's reply and maps it to keypresses
  tmux.ts              resolves a session's pane and sends the keys
  attention.ts         writes the host's per-session urgent flag
  integration.ts       writes the row-status report the host reads
docs/
  structured-sessions.md why structured view (ACP) is not supported
scripts/
  write-aoe-wrapper.mjs generates the plugin-relative launcher
test/                  worker, heartbeat, pane, dialog, reply, tmux, attention-flag, state-probe, manifest tests
```

## Develop

```bash
npm ci          # install deps
npm run lint    # eslint
npm run build   # compile TypeScript to dist/
npm test        # vitest
```

Drive the worker by hand (it reads one JSON-RPC request per line on stdin):

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"plugin.agent-of-empires.aoe-freebuf.status","params":{}}' \
  | node dist/index.js
```

## Worker protocol

The host spawns the worker and exchanges newline-delimited JSON-RPC 2.0 messages
over stdio. The worker answers a request whose method ends in `.status` and exits
cleanly when stdin reaches EOF. A request:

```json
{"jsonrpc": "2.0", "id": 1, "method": "aoe-freebuf.status", "params": {}}
```

A response:

```json
{"jsonrpc": "2.0", "id": 1, "result": {"ok": true, "runtime": "node", "message": "..."}}
```

Unknown methods return a JSON-RPC error with code `-32601`. See the
[plugin authoring guide](https://agent-of-empires.com/docs/development/writing-plugins/)
and the [plugin API reference](https://agent-of-empires.com/docs/plugin-api/).

## Release

Release Please opens a PR with the next version and changelog. If GitHub
requests approval to run the bot's checks, select **Approve workflows to run**
on the latest commit. Review the release PR and merge after CI passes.

Before using this workflow, enable a tag ruleset that covers stable release
tags and blocks updates and deletions without bypass, while allowing Release
Please to create tags. The publisher cannot lock a tag during publication.

A retry leaves invalid or unexpected draft assets untouched. Ask a maintainer
to inspect the draft if publication stops for this reason or if workflow files
changed on `main` after the tagged commit. A retry of an older version does not
replace a newer stable release as Latest. If a newer run supersedes a pending
publisher, retry the unpublished draft from `main`.

The merge tags the release commit and creates a draft. GitHub Actions checks
that exact commit and uploads the source archive and SHA-256 before making
it public. Retry an unpublished draft with
`gh workflow run release.yml --ref main -f tag=vX.Y.Z`. Do not move release tags
or use this workflow to change an already published release.

If Release Please fails before creating a draft, fix the failure and rerun
**Release Please** from `main` (`gh workflow run release-please.yml --ref main`).
Use `release.yml` only after a draft exists. If a tag exists but the draft
cannot be recovered, leave the tag unchanged and ask a maintainer to recover
the draft for that exact commit.

To get listed in the Agent of Empires featured index, see the authoring guide's
publishing section.

## License

MIT
