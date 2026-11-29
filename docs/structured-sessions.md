# Structured view (ACP): why Freebuff stays terminal-only

Status: decided 2026-11-29. Applies to 0.2.x.

## Decision

This plugin neither ships nor declares structured-view support for Freebuff, and
its worker must not create one. Freebuff sessions run in terminal view; the
plugin's contribution stays a row status, an attention flag, and
human-initiated replies to a blocking dialog.

Structured support becomes possible only when every item in
[the gate](#gate-before-any-structured-support-ships) holds. Until then the
honest answer to "structured Freebuff session?" is no.

## What a structured session requires

The structured view *is* ACP: AoE is the client and the agent is the server
(<https://www.agent-of-empires.com/docs/structured-view/>). An agent with no ACP
adapter always runs in terminal view.

The plugin cannot supply that adapter:

- `[[agent_integrations]]` has no ACP field (`tool`, `provider_versions`,
  `command`, `replies`, `launch.*`, `detection`, `reply_fallback`, `session_id`
  only), so a manifest cannot point the host at an ACP command
  (<https://agent-of-empires.com/docs/plugin-api/>).
- `agent_acp_cmd` is user configuration for a *custom* agent, and "built-in
  names take precedence", so a plugin-declared `freebuff` tool cannot use it to
  register itself
  (<https://www.agent-of-empires.com/docs/guides/configuration/>).

So a structured Freebuff session needs `freebuff --acp` to exist and the host to
know about it through its ACP registry. Both are upstream changes, not this
plugin's.

## What the terms say

[Free Access and Human Use](https://freebuff.com/terms-of-service) (effective
2026-11-12; the 2026-12-26 revision keeps this wording) says free access is
"provided for individual, human-directed use through the normal interfaces and
intended functionality of our products", and unless written permission is
given, you may not:

- "Access free AI model inference except through normal use of an official
  Company product that offers it. You may not call the underlying servers or
  endpoints directly or through scripts, custom clients, wrappers,
  integrations, or third-party software."
- "Use a bot, script, macro, headless browser, autonomous agent, or similar
  automation to operate our products or submit requests. A human must initiate
  each session and remain actively present while it runs."

That is why `acp-adapter/` was removed in b2a6211: it drove the TUI through a
tmux pane to submit turns. Rebuilding that bridge — even a cleaner one, even
read-mostly — reproduces the same breach.

## The backend enforces it, too

This is not only a policy reading. Freebuff's own ACP work records an external
wrapper being refused with "Freebuff free mode only works through the official
Freebuff CLI, Freebuff Desktop and freebuff.com… this request came from a
third-party client, harness or proxy", and a dev-build `--acp` returning
`403 third_party_client_warning` with a strike recorded
(<https://github.com/CodebuffAI/freebuff/pull/1611>,
<https://github.com/CodebuffAI/freebuff/pull/1672>). A strike is a ban risk for
the user, so a technically working bridge is worse than no bridge.

Freebuff 0.2.38, the current npm release, still exposes only `login`, `doctor`,
`--continue`, `--cwd`, and `--trust-agents`: no `--acp`. Both ACP pull requests
are open and unmerged (checked 2026-11-29).

## Allowed paths

1. **Upstream `--acp` in the official, allowlisted binary.** The only design the
   backend accepts, because the ACP surface reuses the CLI's own session
   admission and signing. Then AoE adds a registry entry (`freebuff`,
   `freebuff --acp`) and structured view works with no bridge. The plugin needs
   no new capability: `provider_versions = [">=0.2.36, <1.0.0"]` already admits
   such a release.
2. **Written permission** from Freebuff for an out-of-tree adapter. The terms
   repeatedly carve out "unless we give you written permission", so asking is
   legitimate; building on the assumption that it will be granted is not.
3. **Terminal view**, which is what ships: pane capture classifies the session,
   the attention flag and integration report surface it, and a human answers a
   blocking dialog. This covers most of what structured view is used for
   without submitting anything on the user's behalf.

## Rules

- No TUI bridge, ACP or otherwise, and no reviving `acp-adapter/`.
- No plugin-created structured Freebuff session and no `sessions.turn.send` to
  one. AoE permits both (`session.create`, `session.prompt`,
  `session.unattended`), which is exactly the autonomous-request shape the terms
  prohibit.
- Once `--acp` ships, keep every turn human-driven: each prompt typed in AoE's
  composer, each approval clicked. Never unattended, never auto-approved.
- Replies stay human-initiated and one dialog at a time. `tmux send-keys` is
  automation of input and the closest thing in the shipped plugin to the line;
  do not extend it to submitting prompts or turns, and keep "Freebuff stays the
  approval authority" absolute.

## Gate before any structured support ships

1. `freebuff --acp` appears in an official, allowlisted npm release — verified
   with `freebuff --help`, not a dev build or a Git checkout.
2. A structured session started from that binary completes a human-typed turn
   with no `403 third_party_client_warning` and no strike recorded.
3. AoE knows the agent: a registry entry, or a documented custom-agent mapping
   for users. The plugin still contributes no ACP command.
4. The plugin has no code path that creates a Freebuff structured session or
   sends it a turn; a test asserts the manifest advertises none.

## Request to Freebuff

Posted 2026-11-29 as a comment on
<https://github.com/CodebuffAI/freebuff/issues/319#issuecomment-7256529278>.
The issue — "[Feature request] ACP Support", open since long before the plugin
existed — had been auto-marked stale twice, so the comment also keeps it open.
`support@freebuff.com` is the fallback if the issue goes quiet.

The comment, minus its AI-authorship footer:

> I maintain the Agent of Empires plugin for Freebuff
> ([agent-of-empires/plugin-freebuf](https://github.com/agent-of-empires/plugin-freebuf))
> — one more consuming-side client, after @espetro's #1611 and
> @nicholaslilly's #1672. Two asks, then why we ship terminal-only today.
>
> **1. Is `--acp` still planned, and will it land in an official allowlisted
> release?** npm `freebuff@0.2.38` still exposes only `login`, `doctor`,
> `--continue`, `--cwd` and `--trust-agents`. The release is what unblocks us;
> the PR alone doesn't.
>
> **2. If it ships, may a local ACP client like AoE drive it?** Every turn would
> be typed by the user in AoE's composer and every approval clicked by them —
> no unattended turns, no automatic approvals.
>
> We didn't build a bridge because the Free Access and Human Use terms rule out
> wrappers, custom clients and integrations for inference, and require a human
> to initiate each session and stay present; the backend refuses third-party
> clients with `403 third_party_client_warning` and records a strike. That's the
> same wall @espetro hit, so the plugin stays terminal view only. It already
> declares `provider_versions = [">=0.2.36, <1.0.0"]`, so an official `--acp`
> needs no change on our side — AoE just adds a `freebuff --acp` registry
> entry.
>
> Happy to test against a dev build once it's allowlisted, and to document the
> constraint for users either way.

Nothing moves until the gate above is met: a reply is not permission, and
a dev build is not an allowlisted release.
