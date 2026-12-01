# Changelog

All notable changes to Mighty Max are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/) and the
project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.14.2] — 2026-11-30

Stops a turn from reading without ever changing anything.

### Added

- **A turn that stalls is told to act.** A model can spend a whole turn
  opening files it already opened and grepping for things it already
  grepped. Every one of those calls is individually reasonable, so nothing in
  the request stream looked wrong — but the turn made no progress and the
  user waited for an edit that never came. Two patterns are now detected:
  a run of read-only calls with no write among them, and the same call made
  again and again. When one trips, the model is told to stop exploring and
  make the change, or to answer the question with what it already has.

  The repeat rule compares the call's arguments as well as its name, so
  three greps with different patterns count as three different questions.
  Only the current turn's calls are assessed — the host resends the whole
  conversation on every round, so reads from an earlier turn do not count
  against the turn being served.

## [0.14.1] — 2026-11-24

Fixes VS Code's thinking-level control, which had nothing to bind to.

### Fixed

- **VS Code's reasoning-effort control now works.** The extension published
  its effort under a `thinkingEffort` key and read the user's choice back from
  the same key, but VS Code reads only `reasoningEffort` — so raising the
  thinking level changed nothing and every request fell back to
  `mightyMax.m31ThinkingEffort`. The effort is now published under
  `reasoningEffort`, and the model's published default tracks the setting, so
  the picker and the setting stay in sync and an explicit picker choice still
  wins.
- **A reply that loops is cut short.** A model stuck emitting the same lines
  ("Now." / "Writing." / "Let me write.") ran until it hit the output limit.
  Both the visible text and the reasoning channel are now watched, and a
  looping reply ends with an error instead of running on.
- The default system prompt now tells the model to act on the task in the
  current turn and to reply with what it did, rather than announcing the next
  step and re-reading files it has already read.
- The README's Configuration section was a 1,000-character-wide Markdown table
  that the Marketplace page rendered as one run-on paragraph of pipes and
  dashes. It is now a list, one entry per setting, with the same scope, default
  and description.

### Changed

- **An HTTP error no longer rotates API keys.** It is a property of the
  request, not of the key, and the transport has already spent its retry
  budget on 5xx — rotating replayed a doomed request against every key in the
  pool. The failure now surfaces with a message that says what to do instead.

## [0.14.0] — 2026-11-17

Reins in MiniMax overthinking and keeps long sessions coherent.

### Added

- Overthinking clamps: `xhigh`/`max` effort is sent as `high`; `low`/`medium`
  effort cap per-turn `max_tokens`; a reasoning-only `length` stop is retried
  once with thinking off (M3) or `low` effort (M3.1 Flash).
- The `max_tokens` context clamp uses the native `count_tokens` result once the
  estimate passes half the window.
- `mightyMax.enableContextCompaction`: pruned history is summarized (cached,
  incremental) instead of dropped.
- `mightyMax.outputTokenBudget` / `outputBudgetWindowMinutes`: rolling hard cap
  on total output tokens across turns.
- Context clamp pre-deducts expected reasoning tokens by effort; if sizing the
  request throws, it is sent with reasoning off and the floor budget.
- Content-filter handling: a filtered turn shows a notice; with
  `mightyMax.streamUnreviewedOutput` off, output is held until the stream's
  verdict. Anthropic `refusal` stops now map to the content filter.
- "Summarize pruned history" toggle in the Settings submenu of Manage.
- Clearer quota display: the status-bar percentage names its window (`5h 27%`),
  the tooltip and Usage panel show local reset times ("resets in 55m (10:00)")
  and mark the limiting window, window names come from their real length, the
  video pool's daily/weekly counts are shown, tooltip clocks say which zone they
  are in, and "pay-as-you-go key", "couldn't reach MiniMax" and "unrecognised
  response" are now distinct messages.

### Changed

- **`xhigh` and `max` effort are now sent to MiniMax as `high`.** Only
  `default` still reaches the API's own (deepest) depth. `low` and `medium`
  also cap per-turn `max_tokens` (16,384 / 32,768) on M3.1 Flash.
- **History compaction is on by default** (`mightyMax.enableContextCompaction`).
  Turns that prune more history make one extra low-effort request; turn it off
  in Manage → Settings, or set the option to `false`, to keep plain dropping.

### Security

- Cleared the open Dependabot alerts by overriding `minimatch` to `^11.0.1`
  (denial of service via glob amplification) and `serialize-javascript` to
  `^7.1.3` (XSS). Both are dev-only transitive dependencies and do not ship in
  the extension.
- Folded in the open Dependabot updates: dev-dependency group (`@vscode/vsce`
  4.1.1, `prettier` 3.10.1, `rimraf` 6.1.4, `typescript-eslint` 8.72.2) and
  `softprops/action-gh-release` 3.0.4.
- Compaction sends the exchanges being pruned to MiniMax, to the same endpoint
  and with the same key as a normal turn, as a summary request. Summaries are
  held in memory only (at most eight, never written to disk) and are not
  logged; logs carry counts only. See `SECURITY.md`.

## [0.13.1] — 2026-11-05

Hotfix. Agent turns on MiniMax-M3.1-Flash could look hung because the
default thinking depth was the slowest one.

### Changed

- **`mightyMax.m31ThinkingEffort` now defaults to `medium` (was `max`).**
  M3.1 Flash always thinks, so `max` made routine agent turns slow.
  Explicit settings are unaffected. Choose `default` to omit
  `output_config.effort` (MiniMax then thinks at `max`), or `max` to
  keep the old behaviour. M3 and the M2.x family ignore the field.

## [0.13.0] — 2026-11-03

Minor release. Acts on a comparison against MiniMax Code.app: it fixes
usage accounting and the live model list, makes `toolFilterStrategy`
do what it documents, uncaps the output budget, and adds image and
attachment handling and MCP tool search. Two MCP discovery tools are
removed — see **Removed**.

### Fixed

- **The Anthropic dialect never reported usage.** M3 and M3.1-Flash,
  which speak it, produced no `usage` event, so cache accounting and the
  usage gauge were dead on the path every current model takes. Input and
  cache counters from `message_start` are now merged with the running
  output count from `message_delta` into one event per turn, with a
  `message_stop` fallback for servers that omit `message_delta`.
- **New MiniMax models never reached the picker.**
  `CatalogAdapter.setLiveModels()` had no call site, so the ids returned
  by `/v1/models` during key validation were discarded. They now feed the
  catalog at startup and on every validation. Media models (H3, H3-Max,
  image-01) never enter the chat picker, and retired models keep their
  deprecated entries.
- **`mightyMax.toolFilterStrategy` was dead configuration.** The setting
  and `SMART_TOOL_FILTERING.md` described a relevance/usage scoring that
  did not exist; the cap evicted by VS Code's arbitrary order. After
  history-referenced and always-include tools are pinned, the remaining
  slots are now filled by score: `relevance` (prompt/name/description
  overlap), `usage` (calls this session) or `hybrid` (`0.6 / 0.4`). The
  "dropped tools" log lists the top-scored kept tools. The documentation
  and the README row are corrected.
- **`tool_choice: none` still sent every tool schema.** It now withholds
  the `tools` array on both dialects.
- **Output was capped at 32K though 128K is advertised.** See
  `mightyMax.maxOutputTokens` below; the token budget now follows the
  catalog and the room left in the context window.
- **The token-plan URL ignored `mightyMax.baseUrl`.** It is derived from
  the base URL (`api.minimaxi.com` → `www.minimaxi.com`).
- **MCP search edge cases** (found while testing the new search tool):
  the search and load tools were counted as MCP server tools, so they
  appeared as phantom servers, crowded real results and could invoke
  themselves; a hyphenated server id such as `mcp_sequential-th_*`
  vanished from the inventory; and a description containing a numbered
  list forged extra `N. <name>` result lines.

### Added

- **`mightyMax.maxOutputTokens`** (default `64000`). Bounded by the
  model's catalog budget and dynamically clamped to the context window
  minus the estimated input, so a long conversation no longer overflows
  into an HTTP 400 and a short one gets the full budget.
- **`mightyMax.contextWindow`** (`512000` or `1000000`, default
  `1000000`). Picks the window the M3 family advertises; the input
  budget is the window minus the 128K output budget. The 1M choice is
  tagged "(higher usage)" in the picker.
- **Thinking controls in the model details pane.** M3.1-Flash gets a
  *Thinking effort* dropdown, M3 a *Thinking* (adaptive / disabled) one,
  via the host's `configurationSchema`. Older hosts ignore it and the
  `mightyMax.*` settings keep applying. `mightyMax.m31ThinkingEffort`
  also gains a `default` level that leaves depth to MiniMax.
- **The image tool returns its images to the model**, so it can see and
  iterate on its own output, and accepts `referenceImages` (one local
  png/jpg/webp, up to 10 MB) as an image-01 subject reference.
- **`mightyMax.useFilesApi`** (default off). Uploads attached images and
  videos of 64 KB or more and sends an `mm_file://` reference instead of
  inlining base64 on every turn and retry. Fail-open and cached for 12
  hours.
- **`mightyMax.requestsPerMinute`** (default `0`, off). Paces requests
  per API key instead of sending bursts into a 429.
- **`mightyMax.cacheTtl`** (`default`, `5m`, `1h`). Stamps a retention
  `ttl` on cache breakpoints. Opt-in: MiniMax accepts the field, but the
  billing of a longer lifetime is undocumented.
- **`mcp_search_tools`**: a BM25 relevance search over every loaded MCP
  tool (names, descriptions and parameter names; camelCase- and
  CJK-aware, with stop words and light stemming). It replaces browsing
  one server at a time.
- **Session token totals in the status-bar tooltip** for keys with no
  Token Plan quota: turns, input, output and cache-hit rate.
- **Video output dimensions** in the video tool result.
- **Retired-model replacement.** A request on a model that is deprecated
  *and* no longer in `/v1/models` is sent as the first current model
  instead of failing; a healthy model is never swapped.

### Changed

- **The default picker detail now reads `1M ctx (higher usage) · …`.**
  The window itself is unchanged.
- **`mightyMax.toolFilterStrategy` now has an effect**; its enum
  descriptions and the README row describe the real behaviour.

### Removed

- **`mcp_list_servers` and `mcp_list_tools` are gone**, replaced by
  `mcp_search_tools`. `mcp_load` is unchanged. A session or prompt that
  names either removed tool will get a "tool not found"; point it at
  `mcp_search_tools`.

- **Open VSX publishing is dropped, not deferred.** The `greysquirr3l`
  namespace was granted on Open VSX on 2026-07-24, so the release
  workflow's "namespace pending, re-enable when granted" note had been
  stale for months. We publish to the VS Code Marketplace only, so the
  commented-out `ovsx publish` step is gone rather than left as a
  breadcrumb to uncomment.

  This supersedes the 0.4.0 note that re-enabling "only requires
  dropping a token into the secret, no workflow change" — the step no
  longer exists, so re-enabling is now a deliberate change with a
  dependency to pin, not a one-liner.

### Dependencies

- `@vscode/vsce` 3.9.2 → 4.1.0, which also drops the transitive
  `undici`, `fast-uri` and `markdown-it` from the lockfile.
- Dev dependencies: `@types/node` 26.6.6, `eslint` 10.13.0, `prettier`
  3.9.10, `typescript-eslint` 8.72.1. `qs` override `^6.17.1`.
- GitHub Actions (still SHA-pinned): `setup-node`, `download-artifact`
  8.0.2, `upload-artifact` 7.0.2.

## [0.12.0] — 2026-10-31

Minor release. Fixes the bundled agents' `model:` pins — they have never
resolved — and renames the catalog's model display names, which is a
breaking change for anything that spells out a qualified name.

### Breaking

- **The model display names no longer repeat the vendor, so every
  qualified name changed.** `M3 (MiniMax)` is now `M3`, `M3.1 Flash
  (MiniMax)` is now `M3.1 Flash`, and so on for M3.1 Flash Preview,
  M2.7, M2.5, M2, and M1. VS Code shows the provider's own display
  name next to the model, so the suffix was stutter; it also made every
  qualified name double up, `M3.1 Flash (MiniMax) (minimax)`.

  A qualified name is `"<model name> (<vendor>)"` — it is what VS Code
  matches an agent's `model:` attribute against, and the only form that
  resolves. **If you pinned one of these models in your own agent file,
  update the pin** to the new name (`M3 (minimax)`, `M3.1 Flash
  (minimax)`, …). A pin that no longer matches is dropped *silently*:
  the agent then runs on whatever model you last selected, with only a
  line in the VS Code log to show for it.

  Model **ids** are unchanged (`MiniMax-M3.1-Flash`, `MiniMax-M3`, …).
  Anything that references a model by id — a chat session, the
  `minimax/MiniMax-M3` form, the utility-model override — is
  unaffected.

### Fixed

- **The bundled agents' `model:` pins never matched a model — they were
  dropped silently.** `max-planner` and `max-review` pinned
  `M3.1 Flash (MiniMax)`, the catalog *display name*. VS Code does not
  resolve an agent's `model:` attribute that way: it compares the
  authored string against the model's **qualified name** —
  `"<model name> (<vendor>)"`, i.e. `M3.1 Flash (minimax)` —
  and drops anything that does not match. The pin therefore never
  applied, and both agents ran on whatever model the user last
  selected, with only `[chat] Node of the models "M3.1 Flash (MiniMax)"
  not found` in the VS Code log to show for it.

  Both agents now pin the qualified name, and the domain validator
  only accepts qualified names so a bare display name cannot creep
  back in. The manifest test derives the expected pin from the model
  catalog rather than hardcoding it, so renaming the model or the
  vendor fails the build instead of quietly unpinning every agent.

  This also corrects the claim below that the pin "is the catalog
  display name — the same string VS Code's agent-file editor writes".
  For the default (VS Code) agent harness the editor writes the
  *qualified* name; only the GitHub Copilot harness uses the
  provider-qualified runtime id (`MiniMax-M3.1-Flash`). The Copilot
  harness resolves a BYOK model by id and excludes BYOK models from its
  name-alias matching, so a display-name pin could not have resolved
  there either.

- **The README documented `chat.utilityModel` in a form VS Code does
  not accept.** It showed `"minimax:MiniMax-M3"` — colon-separated —
  where the setting is slash-separated, `"minimax/MiniMax-M3"`. The
  value is written in that form by the `Mighty Max: Configure Utility
  Models` command, so copying the README's version left the setting
  pointing at nothing.

### Changed

- **The model names no longer repeat the vendor.** Every catalog entry
  dropped its `(MiniMax)` suffix — `M3 (MiniMax)` is now `M3`,
  `M3.1 Flash (MiniMax)` is now `M3.1 Flash`, and so on for M3.1 Flash
  Preview, M2.7, M2.5, M2, and M1. VS Code shows the provider's own
  display name next to the model, so the suffix was stutter; it also
  made every qualified name double up, `M3.1 Flash (MiniMax) (minimax)`.

  This is a breaking change for qualified names — see **Breaking**
  above. Model **ids** are unchanged (`MiniMax-M3.1-Flash`,
  `MiniMax-M3`, …), so nothing that references a model by id — a chat
  session, the `minimax/MiniMax-M3` form, the utility-model override —
  is affected. The agents' `model:` pins move with the rename, to
  `M3.1 Flash (minimax)`.

- **The bundled agents now pin M3.1 Flash instead of M3.**
  `max-planner` and `max-review` have been pinned to M3 since they
  shipped, so every run of either agent used M3 even after
  `MiniMax-M3.1-Flash` went GA in the catalog. MiniMax released
  `MiniMax-M3.1-Flash` on 2026-10-19: the same 1M-context frontier
  multimodal coding tier, with tunable thinking depth
  (`output_config.effort`, controlled by `mightyMax.m31ThinkingEffort`)
  and roughly half M3's per-token price. Both pins move to it.

  The manifest test now guards both agents' pins against drift, and
  asserts the pinned model is still a live (non-deprecated) catalog
  entry: hiding a deprecated model drops it from the host's model
  cache, which silently resets a pinned session to the default model.

- **M3 and M3.1-Flash advertise a 1M context window instead of
  1.128M.** MiniMax documents one number for these models — a
  1,000,000-token context window — and publishes no output cap at
  all. VS Code derives the window it shows from `maxInputTokens +
  maxOutputTokens`, so advertising 1M of input *plus* 128K of output
  claimed a 1.128M window that MiniMax does not serve. The catalog
  now reserves the output budget from the window, the way the M2.x
  entries already did (196 608 + 8 192 = 204 800): 872 000 input +
  128 000 output = 1 000 000.

  `models.dev` currently lists a 524,288-token output cap for these
  two models, which is where the drift came from — but MiniMax
  documents no output cap and that figure is an aggregator's estimate;
  taking it at face value would advertise a 1.5M window. The
  chat-provider still clamps the actual request's `max_tokens` to 32K
  (opencode `OUTPUT_TOKEN_MAX`); the catalog value drives the picker
  UI and the context-window widget, not the request body.

## [0.11.0] — 2026-10-29

Minor release. Declares a real per-request tool cap for every model so
the Agent Host stops shipping tool sets larger than MiniMax can
actually serve, hides the wound-down M1 and M2.x families from the
model picker behind a setting, and stops MiniMax's native tool-call
protocol from rendering as raw markup in the chat — without eating the
model's answer along with it.

### Added

- **Every model now declares a per-request tool cap, and the cap
  actually reaches the Agent Host.** `capabilities.toolCalling` is
  typed `boolean | number`; a positive integer means "this model
  supports tool calling, and at most this many tools per request",
  which VS Code uses to truncate the tool list it hands the provider.
  Curated defaults: M3 and M3.1-Flash-Preview to 128, the M2 family to
  60, M1 to 30, with `true` reserved for the live `/v1/models`
  fallback path. This matters on MCP-heavy installs where Copilot, MCP,
  and extension language-model tools combine past 100 entries and blow
  past the model's real limit.

  **The cap was previously declared but discarded.** The publish site
  collapsed the field with `entry.capabilities.toolCalling ? true :
false`, so the Agent Host received a plain boolean and the cap did
  nothing — while the model picker already advertised `tools (<=128)`
  from the catalog's `detail` string. The picker promised a limit the
  code was not enforcing, which is the same class of bug as two
  matchers disagreeing about a default. `toLanguageModelChatInformation`
  now forwards the value verbatim, with a regression test that fails
  against the old coercion.

  No version gate is needed. `@types/vscode` 1.125.0 — this extension's
  engine floor — already declares `toolCalling?: boolean | number` and
  documents the numeric form, so every host we are allowed to run on
  accepts it. A host that ignores the number reads it truthily and
  degrades to the previous "tools supported" behaviour.

  Note that these caps are the model's ceiling, not our wire payload.
  `mightyMax.enableSmartToolFiltering` (default on) still trims the set
  to `mightyMax.maxTools` (default 64) before the request, so M3
  effectively ships at most 64 tools on a default install. That
  ordering is intentional: the host-side cap stops an oversized set
  reaching us, and the filter keeps the payload small for latency.

- **`mightyMax.showDeprecatedModels` (default `false`) — MiniMax is
  winding down the M1 and M2.x families, so they now hide from the
  model picker.** The picker shows `MiniMax-M3` and
  `MiniMax-M3.1-Flash`; `M2.7`, `M2.5`, `M2`, `M1`, and the
  `MiniMax-M3.1-Flash-Preview` id carry a `deprecated` flag and are
  filtered out unless the new setting is enabled.

  Deprecation hides, it never deletes. Every entry stays in the
  catalog with all of its metadata, and `getModel` still resolves a
  deprecated id, so a request that names one still works. **It does,
  however, remove the model from VS Code's model list** — the host
  builds that list from the models the extension advertises, so a
  chat session pinned to a model that leaves the list is reset to the
  default model rather than continuing on the old one. Enabling
  `mightyMax.showDeprecatedModels` puts the model back. Earlier drafts
  of this note claimed hiding was purely a display decision that
  revoked nothing; that was wrong about the host's behaviour.

  The setting is read fresh at the picker rather than cached, and
  `onDidChangeConfiguration` refreshes the list immediately instead of
  waiting for the next API-key rotation.

  When a request does run on a deprecated model, the log carries a
  warning naming both the model and this setting, so anyone debugging
  "why did this model disappear from the picker?" finds the answer
  without having to guess.

### Fixed

- **The protocol scrubber no longer eats the model's answer.** The
  first cut of the scrubber treated *any* marker as the start of
  protocol and suppressed everything up to the next `>`. A marker with
  no tag behind it — which happens whenever the model writes the
  sequence without a protocol tag — therefore swallowed the prose that
  followed it, potentially a whole paragraph, and a `>` in ordinary
  prose truncated the rest of the sentence. The scrubber now only
  enters a protocol region when a tag actually follows the marker; a
  bare marker is dropped on its own and the text behind it reaches the
  widget intact.

  Two related leaks are closed with it. A marker that ended a delta
  was previously resolved as "no tag follows" before the next delta
  arrived, so a tag split across the boundary was rendered as visible
  markup. The decision is now deferred until the next byte arrives. And
  the half-marker carry was matched case-sensitively while the marker
  itself is matched case-insensitively, so a marker split across deltas
  in a different case leaked verbatim; both now agree.

  An unterminated protocol tag is bounded, so a stray marker followed
  by more than 512 characters of prose releases the prose instead of
  swallowing it.

- **The utility-model command no longer points at a retired model.**
  `mightyMax.configureUtilityModels` wrote
  `chat.utilitySmallModel = "minimax/MiniMax-M2.5"`. M2.5 is hidden
  from the picker, and VS Code builds the utility-model enum from the
  models an extension advertises — so the setting could never resolve
  and the Copilot warning it was meant to fix stayed. MiniMax has
  since retired the whole M2.x family, so those requests would fail
  upstream even if the setting did resolve. The small utility model is
  now `MiniMax-M3.1-Flash`: GA, and the cheapest model MiniMax
  serves. A regression test asserts that both utility-model targets
  are still advertised, so a future deprecation cannot silently
  reintroduce the same dead setting.

- **M3.1 Flash is advertised under its GA id, `MiniMax-M3.1-Flash`.**
  The preview id appears in none of MiniMax's current documentation.
  The picker now shows the GA id. `MiniMax-M3.1-Flash-Preview` is kept
  as a deprecated alias so a session pinned to it still resolves, and
  it sends the GA id on the wire, so the request always names a model
  MiniMax currently serves.

- **MiniMax's native tool-call protocol no longer renders as raw
  markup in the chat.** M3.1 intermittently writes its protocol into
  the Anthropic `text` channel instead of a structured `tool_use`
  block, so the chat widget showed the marker, the tag, and the tool
  name as visible text. The mapper now scrubs the marker and the tag it
  introduces from the text channel before it reaches the widget, and
  keeps the surrounding prose.

  The scrub is a streaming state machine, because the protocol arrives
  split across deltas at arbitrary boundaries — the captured stream
  breaks one closing tag across three of them. A trailing fragment that
  could still grow into a marker is withheld (capped at 13 characters)
  and re-examined with the next delta; whatever is still withheld when
  the stream ends is flushed as text, so an ordinary trailing `<` can
  never be swallowed. State is owned per request rather than per
  module, so a subagent streaming alongside its parent cannot read or
  drain the other's carry.
  Two deliberate limits. Only marker-anchored markup is removed, so a
  user-authored XML template that merely resembles protocol survives
  untouched — the marker is the one sequence that cannot occur in
  prose. And the scrub does not parse the leaked text back into a tool
  call: every stream in the capture that leaked also produced real tool
  deltas, so the structured call is always present and re-parsing would
  risk duplicating it.

  Replaying all eight captured streams (21,201 text deltas, ~397k
  characters) removes exactly the 32 protocol characters and changes
  nothing else.

- **`Stream finished` no longer logs `toolCallCount: 0` for every
  request.** The count came from `currentToolCallIds`, which
  `flushAccumulator` only populates *after* the finish event is logged,
  so the field could never report anything but zero — 800 of 800
  streams in a captured log. That makes every agent turn look like it
  produced no tool call, which is actively misleading when diagnosing
  exactly this class of bug. The log now reports `toolCallDeltas` (what
  the transport actually saw) alongside `toolCallIds` (what was
  finalized).

- **The tool cap's fallback no longer disagrees with the manifest.**
  `mightyMax.maxTools` is 64 in the manifest and 64 in the domain
  constant, but the chat-provider's fallback read a hand-copied `60`.
  That fallback only fires when the host exposes no settings API, so
  the drift was invisible in normal use — and invisible in exactly the
  situation where a wrong number is hardest to notice. Both fallbacks
  now read the domain constant, so the cap cannot drift again.

- **The README's settings table now matches the manifest.** Fifteen of
  the twenty-four settings had no row at all, including
  `mightyMax.showDeprecatedModels`, `mightyMax.m31ThinkingEffort`,
  `mightyMax.systemPrompt`, and every media setting — a setting with
  no README entry is a setting a user cannot discover. The
  `alwaysIncludeTools` row also listed a six-entry pin list where the
  manifest and the code have thirteen, so a user reading the README
  would have overwritten a list that had silently lost
  `runSubagent`, `minimax_subagent`, `view_image`, and the media tools.
  The README also claimed a VS Code 1.109 floor when the manifest
  declares `^1.125.0`, and three rows of the feature table had been
  merged onto one line by an earlier edit, hiding the video-input and
  thinking-block rows entirely.

  A new test compares the manifest, the compiled constants, and the
  README table on every run, so the three surfaces cannot disagree
  again without a failing build.

- **`package-lock.json` matches `package.json` again.** The lockfile
  still said `0.10.0` while the manifest said `0.11.0`, so the
  release workflow's `npm ci` and any audit of the lockfile were
  reading a different version than the one being published.

## [0.10.0] — 2026-10-08

Minor release. Fixes a hard 400 that broke any agent turn where a
tool returned an image, and adds an opt-in diagnostic for a separate,
still-unconfirmed stream-corruption report.

### Fixed

- **A tool result carrying an image reordered itself ahead of its own
  `tool_use`, and the request was rejected outright.** T38 lifts an
  image out of a `LanguageModelToolResultPart` and flushes the binary
  onto the same turn, so a result-carrying turn looks like
  `[tool-result, image]`. Because that turn had image parts, the user
  wire message carrying the image was pushed *before* the tool-result
  flush, producing:

  ```
  assistant(tool_use X) | user([image]) | tool(result X)
  ```

  Anthropic and MiniMax both reject that with HTTP 400,
  `invalid_request_error`: *invalid params, tool call result does not
  follow tool call (2013)*. The orphan reconciler could not catch it —
  that pass checks id **membership** in a conversation-wide set, not
  adjacency, so the result still "found" its call.

  The impact was not marginal. A captured session showed 167 tool
  results against 160 assistant turns, 59 tools in play, and the
  request rejected on every key in the pool — which then rotated all
  three slots looking for an auth fault that did not exist.

  On a `user`-role turn the results now flush *first* and the user
  turn (text plus images) follows. An `assistant`-role turn keeps its
  original order, because that message is the one carrying the
  `tool_use`; flushing its results early would invert them ahead of
  the call they answer. Covered by a regression test that asserts
  strict adjacency.

### Added

- **`mightyMax.captureStream`** (default `off`). A dormant diagnostic
  for intermittent garbled model output — specifically, MiniMax
  emitting its native tool-call protocol into the Anthropic `text`
  channel instead of a structured `tool_use` block, which would
  render raw markup in the chat.

  This is not fixable from the log channel, and not fixable by
  reproducing on demand — the log never contains response bodies (by
  design), and the symptom is unpredictable. So the capture is armed
  in advance: enable the setting, use the extension normally, and the
  rolling 2 MB window will hold the offending stream whenever you next
  notice the garbling. Paste that file, then turn the setting off.

  Writes to `stream-capture.txt` in global storage, deliberately
  **outside** the log channel so the redaction rule is untouched. It
  records response events only — text deltas, tool deltas, finish
  reasons — so it never sees the API key, the `Authorization` header,
  or a request body. It does contain model output, which can echo
  conversation content, which is why it is off by default and should
  be deleted once used. Every filesystem error is swallowed: a
  diagnostic can never break streaming.

  The capture directory is created with `mkdtemp` and mode `0700`,
  and the file itself `0600`. An earlier draft wrote to a fixed
  `stream-capture.txt` with a `/tmp` fallback, which CodeQL flagged as
  `js/insecure-temporary-file` (high severity) — a predictable path in
  a shared world-writable directory is a symlink-attack target. When
  no extension-owned storage directory is available the capture now
  stays off rather than falling back somewhere unsafe.

## [0.9.4] — 2026-10-01

Patch release. Two silent-failure fixes, both the same shape: a
capability was advertised by one surface and unimplemented by another,
so a user could configure it correctly, be told it worked, and get
nothing.

### Fixed

- **`minimax_subagent` was registered but invisible to the model.** The
  tool was registered with a bare `{ invoke }` object. That
  type-checks — the `LanguageModelTool` interface declares only
  `invoke` and `prepareInvocation` — but the VS Code runtime also
  reads `description` and `inputSchema` off the implementation object
  to advertise the tool, which is the escape hatch the MCP search
  adapter already documented and used. With neither field, VS Code
  had nothing to advertise and the tool never entered the model's
  tool list.

  The symptom was visible in a captured 0.9.2 session: three
  `runSubagent` emissions, zero `minimax_subagent`, and the name
  absent from every logged tool array. T35's "prefer our single-box
  wrapper" had been inert since it shipped, so sub-agent results
  still rendered as a wall of collapsible parts. The registration now
  takes `description` and `inputSchema` from the existing
  `buildSubAgentDescriptor()` — the descriptor that was already
  written and unit-tested but only ever called by the test suite — so
  the advertised schema and `validateSubAgentInput` cannot drift.

- **`mightyMax.reservedMcpTools` prefix entries reserved nothing**
  (issue #88). The filter resolved reserved entries with a bare
  `liveMcpToolNames.includes(name)` — an exact array lookup — so a
  prefix like `mcp_github_mcp_se_` matched nothing, because a prefix
  is not itself a tool name. The Manage MCP Tools UI implemented the
  prefix rule separately and displayed "Matches 3 loaded tools", so
  a user could configure a prefix, watch it report a match count, and
  get zero reservation with no error anywhere.

  All three surfaces now share one `matchesToolName` helper
  (exact / prefix-on-trailing-`_` / substring), so they cannot
  diverge again. Two related corrections came with it:

  - `reservedOverflow` is measured on the **resolved** set rather
    than the entry count. Counting entries under-reported badly once
    a single prefix could expand to hundreds of tools — one entry
    reserving 200 tools counted as "1" and reported "fits".
  - Reserved entries that match nothing are now **reported**
    (`unmatchedReserved`) and logged at `warn`, instead of being
    silently dropped. A typo'd tool name is now diagnosable.

Gates: compile clean · `eslint src --max-warnings 0` clean ·
890 tests pass, 0 fail (+12).

### Added

- **`mightyMax.historyMaxChars` caps the whole request.** New setting
  (default 500,000) bounding total conversation history, complementing
  `toolResultMaxChars`, which caps each result. Nothing previously
  bounded the message *count* — a captured session grew to 186
  messages / ~269k chars and ended in a hard 500. When history
  exceeds the budget the **oldest complete exchanges** are dropped. A
  tool call and its result are always dropped together, never split,
  because Anthropic rejects a `tool_result` with no matching
  `tool_use` (error 2013) — a naive "keep the last N messages" slice
  would trade a 500 for a 400. The opening user request and the
  newest exchange are always kept, and pruning emits a
  `history pruned: N message(s), M chars reclaimed` warning.

- **`mightyMax.mcpMaxTools` and `mightyMax.reservedMcpTools` are now
  declared settings.** Both were read by the provider and documented
  in the changelog as user-facing, but were absent from
  `contributes.configuration` — so neither appeared in the Settings UI
  and neither had schema validation. `reservedMcpTools` is the
  setting behind the Manage MCP Tools UI, which could edit a setting
  the user could not otherwise discover. Both are now declared with
  bounds matching the provider's clamp.

### Changed

- **Release PRs are squash-merged.** v0.9.0–v0.9.3 each landed on
  `main` as a single `Release X.Y.Z — …` commit; v0.9.4 was merged
  with a merge commit and left five commits in `main`. The published
  artifact is identical either way. Merge-commit is now disabled at
  the repo level, so "Create a merge commit" is no longer offered and
  the pattern cannot silently regress. Rebase-merge stays enabled —
  for a small two-commit PR it loses nothing, and squash remains a
  per-PR choice rather than a constraint the UI imposes. The release
  checklist is in `.github/pull_request_template.md`; branch deletion
  on merge is also enabled now.

- **`PROGRESS.md` is no longer tracked.** 0.9.1 re-tracked it as the
  orchestrator's canonical project status, on the grounds that its
  history had been invisible to anyone cloning the repo. In practice it
  had drifted: it stops at T36 and mentions neither 0.9.3 nor 0.9.4, so
  it described a project five releases behind rather than its current
  state — the same silent-staleness failure mode this release is about.
  It is now ignored alongside `tasks/`, `AGENTS.md`, and
  `IMPLEMENTATION_PLAN.md`, the other local working files. Git history
  retains every prior revision, so the 0.9.1 rationale is not lost.

## [0.9.3] — 2026-10-01

Patch release. Two themes: sub-agent delegation is structurally
guaranteed rather than incidentally available, and images reach the
model through both entry points. Six separate paths could each drop a
built-in capability on the floor; all are now closed.

### Fixed

- **Images returned by a tool now reach the model.** Asking the agent
  to look at an image and report back produced
  `[tool result data omitted: image/png, 9328978 bytes]` in place of
  the image — the agent could see a file the *user* attached, but
  never one it had just fetched itself (reproduced live against the
  real `view_image` tool). The tool-result wire is string-only, but
  the domain content array already has an `image` variant, so the
  image is now emitted as a sibling content part on the same user
  turn, immediately after the result text it belongs to. Opaque
  binary with no matching content part (`application/octet-stream`
  and friends) still collapses to the short marker.

- **Attached images were rejected on the Anthropic-compatible
  endpoint.** Every image was serialized as
  `source: {type: 'url', url: 'data:image/png;base64,...'}`, but
  Anthropic's image source schema accepts either `base64` (with a
  `media_type`) or a genuine remote `url` — a data URI is neither.
  Since the domain mapper always produces a data URI, **every** image
  was a server-side rejection on the `anthropic` dialect (M3, M3.1
  Flash Preview). Data URIs are now parsed into a proper `base64`
  source. The video branch already did this; images and video now
  share one `parseDataUri` helper so they cannot drift apart again.

  `convertAnthropicContentPart` had **no test coverage at all**,
  which is how a malformed block shipped a full release — every image
  test stopped at the domain mapper. It is now covered directly, and
  `serializeAnthropicRequest` is exported for that purpose.

- **Sub-agent delegation can no longer be evicted by the tool cap.** T35
  removed `runSubagent` from the always-include pin list so the model
  would prefer our `minimax_subagent` wrapper (single chat box
  instead of a wall of blank boxes). That made the built-in sub-agent
  tool *droppable*: on an install with 80+ tools, `mightyMax.maxTools`
  could remove sub-agent delegation for a whole turn with no visible
  error. "Prefer our wrapper" is a description-ordering concern; "the
  built-in is always available" is a correctness one, so both are now
  reserved. `runSubagent` is pinned as a substring entry, which
  covers every name shape VS Code has shipped — bare `runSubagent`
  and the namespaced `agent/runSubagent`. The pin is also
  **unconditional**: a user-configured `mightyMax.alwaysIncludeTools`
  replaces the default list wholesale, so the provider force-merges
  the sub-agent pair into the effective config on every request
  (same precedent as the MCP discovery tools). A user who trims
  their always-include list still keeps sub-agent delegation.

- **The contributed default for `mightyMax.alwaysIncludeTools` was
  stale.** VS Code returns the value from `package.json` when the user
  has not set the setting, so the domain constant
  (`DEFAULT_ALWAYS_INCLUDE_TOOLS`) was only used by the test suite —
  production ran on a 6-entry list missing `vscode_`, `view_image`,
  `runSubagent`, `minimax_subagent`, `manage_todo_list`, and both
  media-generator tools. The manifest default is now in sync with the
  domain constant, and the provider's stub-only fallback reads from
  that constant instead of a hand-copied duplicate.

- **Sub-agent results from the namespaced tool are collapsed again.**
  The result-collapsing step matched the tool name by exact
  membership, so `agent/runSubagent` results were passed through
  un-collapsed and rendered as a wall of blank boxes — the exact
  failure T35 exists to prevent. Matching is now segment-aware
  (`runSubagent`, or `…/runSubagent`), which covers the namespaced
  form without over-matching a look-alike such as
  `runSubagent_report`.

## [0.9.2] — 2026-09-30

Minor release. Closes out the 0.9.x follow-ups: the `videoInput`
capability, the image-01 generator, and repo visibility for
`PROGRESS.md`.

### Fixed

- **Video attachments on M2.x models are now dropped with a warning
  instead of being put on the wire.** MiniMax documents that "The
  M2.7, M2.5, M2.1, and M2 series support text and tool-call
  content blocks only", so a video part on those models was a
  guaranteed rejection with no local explanation. The mapper now
  emits an `unsupported-content` warning naming the model.

  **Correction to the 0.9.0 changelog.** That entry said video input
  "requires a new `videoInput` capability flag + message-mapping
  change". Only the flag was missing — `buildVideoContentPart`, the
  `video_url` wire part, the Anthropic block emission in the
  transport, and the round-trip tests all already existed. The real
  gap was the ungated send, which is what this release fixes.

- **M3 / M3.1-Flash-Preview now advertise `videoInput` in the picker**
  and accept video attachments end-to-end, which they already
  could but never advertised.

### Added

- **Image-01 generation.** MiniMax's `image-01` is wired as both an
  LM tool (`mightyMax_generateImage`) and a command-palette entry
  (`Mighty Max: Generate Image`). The pipeline is
  generate → persist on the same `MediaArtifactStore` and
  `KeyProvider` as video — synchronous, so no polling loop and no
  timeout knob. Supports all 8 documented aspect ratios, or exact
  `width`/`height` (512–2048, multiples of 8), 1–9 images per
  request, reproducible `seed`, and `promptOptimizer`. New setting
  `mightyMax.allowImageToolInChat` (default `true`) gates the
  chat-model surface; the command is always available.

  Two spec details worth calling out:

  - The adapter requests `response_format: "base64"` rather than
    the default `"url"`. The spec warns *"⚠️ Note: url expires in
    24 hours"*, and the artifact store wants bytes on disk, so
    this avoids a second round-trip and removes the expiry window.
  - `aspectRatio` combined with `width`/`height` is **rejected**
    rather than resolved. The spec says `aspect_ratio` "takes
    precedence", which would silently discard the caller's explicit
    dimensions; picking a winner for the caller is worse than
    telling them.

  Speech (T2A) remains unbuilt — it is a streaming-audio shape
  rather than the synchronous request/response these media ports
  assume. Music generation is deliberately **not** being built:
  MiniMax closed the paid Music API to new users on 2026-08-20.

- **`PROGRESS.md` is tracked again.** It is the orchestrator's
  canonical project status and had been sitting in `.gitignore`
  alongside the `tasks/` scaffolding, so its history was invisible
  to anyone cloning the repo. `tasks/`, `AGENTS.md`,
  `IMPLEMENTATION_PLAN.md`, and `features.json` stay ignored —
  those remain local working files.

## [0.9.1] — 2026-09-30

Patch release. Adds the M3.1-Flash thinking-depth control and fixes
a latent HTTP 400 that the 0.9.0 catalog addition made reachable.

### Fixed

- **M3.1-Flash no longer 400s when `m3ThinkingMode` is `"disabled"`.**
  The MiniMax OpenAPI spec is explicit that
  `MiniMax-M3.1-Flash-Preview` "always thinks" and that
  `thinking: { type: 'disabled' }` "returns HTTP 400" for it.
  0.9.0 added the model to the catalog, so any user who had set
  `mightyMax.m3ThinkingMode = "disabled"` (a long-standing
  setting, for M3 latency) and then selected M3.1-Flash hit a
  hard, unexplained 400 on **every** request.
  `getThinkingConfig` now clamps the mode to `adaptive` for the
  M3.1 family and logs an `info` line explaining the clamp. The
  user's depth intent is preserved through the new effort setting
  below.

### Added

- **`mightyMax.m31ThinkingEffort` — M3.1-Flash thinking depth.**
  Sends `output_config.effort` on the Anthropic-compatible
  endpoint, implementing the "tunable thinking depth" the
  M3.1-Flash announcement advertises but 0.9.0 did not expose.
  Five levels — `low` / `medium` / `high` / `xhigh` / `max` —
  defaulting to `max`, which is the API's own default when the
  field is omitted, so "unset" and "explicitly max" behave
  identically.

  Per the spec, this field is **M3.1-Flash-only**: "Other models
  ignore this field." M3 and the M2.x family therefore never see
  `output_config` on the wire.

  `none` is deliberately not offered. The spec states it "is not
  supported for `MiniMax-M3.1-Flash-Preview` and returns HTTP
  400", and M3.1-Flash cannot disable thinking at all — `low` is
  the cheapest available option.

## [0.9.0] — 2026-09-30

Minor release — two additive features, no breaking changes.

- **MiniMax-M3.1-Flash-Preview catalog entry.** The frontier
  multimodal Flash preview is now a first-class option in the
  VS Code Chat model picker under `minimax/MiniMax-M3.1-Flash-Preview`.
  Same 1M-token context, 128K output budget, image input, tool
  calling, and Anthropic-style thinking as M3 — so it picks up
  the existing `getModelSampler` / `getThinkingConfig` /
  `provideTokenCount` branches via the `includes('minimax-m3')`
  match. Beta access is gated to the M Plan / MiniMax Code tier;
  the catalog entry advertises the model but calls /v1/messages
  against your stored API key as usual. **Known gap:** the
  docs note M3 and M3.1-Flash-Preview also accept *video* input
  via Anthropic content blocks; this PR only lights up image
  input. Video input is a separate message-mapping change
  (tracked as a follow-up; will require a new `videoInput`
  capability flag).

- **Hailuo-03 video generation (H3 / H3-Max).** Mighty Max wires
  MiniMax's async video generation endpoint (`MiniMax-H3`,
  `MiniMax-H3-Max`) as both an LM tool and a command-palette
  entry. Run **Mighty Max: Generate Video (Hailuo-03)** from the
  command palette, or let any M-series chat model invoke
  `mightyMax_generateVideo` mid-turn. The pipeline runs
  submit → poll → download → save on the same multi-slot
  `KeyProvider` the chat provider uses, and surfaces the saved
  MP4 via a notification with Open / Reveal / Copy-path actions.
  H3-Max supports subject-reference video (up to 4 reference
  images); H3 rejects it with a clear error. Four new settings:
  `mightyMax.allowVideoToolInChat` (default `true`),
  `mightyMax.mediaOutputDir`,
  `mightyMax.videoPollIntervalMs` (default 5000),
  `mightyMax.videoTimeoutMs` (default 600000). The
  chat-model invocation is gated by `allowVideoToolInChat`; the
  command is always available. Implementation lives in
  `src/lib/domain/{media,media-capability,video-tool}.ts`,
  `src/ports/{video-generator,media-artifact-store}.ts`, and
  `src/adapters/{hailuo-video-adapter,local-media-store,
generate-video-tool-adapter}.ts`.

## [0.8.2] — 2026-09-11

User-facing fix for the "blank rectangles" symptom on sub-agent
tool results in the Copilot Chat widget (PR #77). The model
invocation path is changed; no other surface is affected. See
`tasks/T35-subagent-single-part-rendering.md` for the full
design note and the honest limitation around user-@-invoked
sub-agents.

### Added

- **`minimax_subagent` tool — single-box sub-agent rendering.**
  The chat widget renders each item in a tool result's
  `content` array as its own collapsible card, so VS Code's
  built-in `runSubagent` (which returns one part per emitted
  text delta + one per thinking delta + one per sub-agent tool
  call) shows up as a wall of blank rectangles inside the
  parent agent's tool-result card. Mighty Max now ships a
  custom `minimax_subagent` tool that wraps `runSubagent`,
  internally invokes it via `vscode.lm.invokeTool(...)`,
  walks the multi-part result, and synthesizes it into a
  single `<task>` XML text block. The single-part result
  renders as one box. The default tool-filter pin list
  (`src/lib/domain/tool-filter.ts`) swaps `runSubagent` for
  `minimax_subagent`, so the model prefers the single-part
  variant. The user can still invoke `runSubagent` directly
  via @-mention — VS Code renders @-invoked sub-agents
  outside the LM provider API and we cannot rewrite the
  stored historical message for those (documented
  limitation).

- **Inbound `runSubagent` collapse for model fidelity.** A
  second, invisible-from-the-UI half of the fix: when VS
  Code replays a conversation history that includes a
  `runSubagent` or `minimax_subagent` tool result, the
  vscode-to-domain mapper passes the model's context a
  single `<task>` text string instead of N raw parts (some
  of which were leaking JSON-stringified thinking parts via
  the `LanguageModelToolResultPart → vscodeToDomainMessage
JSON.stringify` fallback path). Tracked under T35.

### Fixed

- **`minimax_subagent` and the three MCP discovery tools
  (`mcp_list_servers`, `mcp_list_tools`, `mcp_load`) now
  actually register with VS Code.** `vscode.lm.registerTool(...)`
  rejects tools that aren't declared in the extension
  manifest's `contributes.languageModelTools`. The runtime
  error `Tool "<name>" was not contributed` was logged to
  the host's `exthost.log` on every extension activation
  and swallowed by the adapter's `try` / `catch` in both
  `registerMcpSearchTools` and `registerSubAgentTool`. All
  four entries are now declared with the canonical schema
  (`name`, `displayName`, `toolReferenceName`,
  `userDescription`, `modelDescription`, `tags`,
  `inputSchema`) borrowed from Copilot's own
  `contributes.languageModelTools`. The adapter code is
  unchanged.

## [0.7.7] — 2026-09-08

Batched dev-dependency and supply-chain hygiene release. No
user-facing behavior change; the version bump is so the
`v0.7.7` Marketplace listing can roll up the five dependabot /
override PRs that landed between `v0.7.6` and the next user-
visible release. The OSSF Scorecard `Vulnerabilities` check
drops from "5 existing vulnerabilities" to 0 with this
release.

### Security

- **OSSF Scorecard `Vulnerabilities` count: 5 → 0.** Five
  transitive-dependency advisories cleared across the 0.7.6
  → 0.7.7 cycle. Three (`brace-expansion` ×2, `diff`) came
  along for free when mocha 12 (PR #75) bumped its own
  transitive tree. Two (`qs` ×2 — GHSA-4mjr-xmp4-gh2g,
  GHSA-x5fp-wj9c-mxmx) needed an explicit `overrides` block
  because no upstream package in our tree has shipped a
  resolution that pulls `qs ^6.16.0` yet. (PR #76.)

### Changed

- **Mocha 11.8.0 → 12.0.0.** Dev-dep major bump via
  dependabot. Zero source-code changes — our tests use Mocha
  BDD globals (`describe` / `it` / `beforeEach` / `afterEach`),
  which haven't changed shape. Build & test (ubuntu/windows/
  macos) green on 12.0.0. (PR #75.)
- **fast-uri 3.1.5 → 3.1.7.** Transitive dev-dep bump via
  dependabot. (PR #71.)
- **softprops/action-gh-release 3.0.2 → 3.0.3.** CI action
  patch bump. (PR #72.)
- **Three safe dev-deps**: `@types/node 26.2.0 → 26.4.1`,
  `eslint 10.8.1 → 10.10.0`, `typescript-eslint 8.67.0 →
8.69.0`. (PR #74.)
- **Engine floor locked at `^1.125.0`.** `.github/
dependabot.yml` now ignores `@types/vscode >= 1.125.1`
  with an inline rationale, so future dependabot PRs won't
  re-open the same `@types/vscode` ↔ `engines.vscode`
  conflict that closed PR #70. The next release that
  intentionally lifts the engine floor (planned minor or
  major) should drop the ignore block in the same commit
  that bumps `engines.vscode`. (PR #74.)

## [0.7.6] — 2026-09-08

### Fixed

- **Smart tool filter dropped VS Code 1.97+ built-ins outside the
  `copilot_` namespace.** The shipped `mightyMax.alwaysIncludeTools`
  default pinned `copilot_` (a prefix pin matching any tool whose
  name starts with `copilot_*`) plus five exact pins (`run_in_terminal`,
  `apply_patch`, `grep_search`, `file_search`, `semantic_search`).
  VS Code 1.97+ exposes a second built-in namespace — the `vscode_*`
  family of language / refactor / search tools
  (`vscode_askQuestions`, `vscode_listCodeUsages`,
  `vscode_renameSymbol`, `vscode_searchExtensions_internal`) — and a
  set of bare-name agent-loop tools (`view_image`, `runSubagent`,
  `manage_todo_list`) that VS Code does NOT put in either
  namespace. When the user's VS Code tool set exceeded
  `mightyMax.maxTools`, the smart filter dropped every one of
  these, breaking agent-mode on a populated toolset (37 tools
  dropped on one observed install: `view_image`, the four
  `vscode_*` tools above, `runSubagent`, `manage_todo_list`, plus
  the MCP / extension tools governed separately by the rolling
  LRU). The default now also pins `vscode_` (prefix pin) and the
  three bare names; user overrides of `mightyMax.alwaysIncludeTools`
  are unaffected. The docstring on `DEFAULT_ALWAYS_INCLUDE_TOOLS`
  in `src/lib/domain/tool-filter.ts` is rewritten to explain why
  the `copilot_` prefix alone is not enough.

- **MCP search invokers declared in `contributes.tools`.** The
  three 0.7.5 invokers (`mcp_list_servers`, `mcp_list_tools`,
  `mcp_load`) were registered at activation time via
  `vscode.lm.registerTool` but never declared in
  `contributes.tools`. VS Code 1.97+ emits
  `Tool "X" was not contributed.` warnings on every activation
  when a programmatically-registered tool lacks a manifest
  declaration, and on newer stable builds the host's
  `LanguageModelToolsService.registerToolImplementation` throws
  when the tool data isn't pre-registered. Each tool is now
  declared in `contributes.tools` with its description, tags,
  and JSON Schema — matching the descriptors in
  `src/lib/domain/mcp-search-tools.ts` byte-for-byte. The
  activation-time `registerTool` calls remain as the
  implementation-provider path; the manifest entry is the
  metadata path. Combined effect: the VS Code host always sees
  a consistent tool definition across package.json readers and
  the API surface, and the "was not contributed" warning is
  silenced.

- **Manifest-contract integration test pinned to the post-0.3.1
  schema.** The integration test asserted the deprecated
  `languageModelChatProviders[*].managementCommand` property
  that 0.3.1 removed (replaced by the
  `configuration.properties.apiKey` schema, then re-reinforced
  by 0.7.4's command-palette auto-discovery). The test was
  reverted back to the legacy shape at some point and broke
  every host-based test run. It now asserts
  `managementCommand === undefined` AND the replacement
  `configuration.properties.apiKey.type === 'string'` /
  `secret === true` so both halves of the migration are pinned.

- **`@vscode/test-cli` 0.0.15 / `@vscode/test-electron` 3.1.0
  installed (were 0.0.11 / 2.4.1).** The lockfile had drifted
  below the declared versions in `package.json`. Older
  `test-electron` (≤2.4.x) spawns VS Code via an `Electron`
  binary path that VS Code 1.130+ no longer ships, so every
  host-based profile failed with
  `spawn .../Electron ENOENT` before any tests could run. The
  pair matches what 0.7.1's release notes already pinned; the
  lockfile is now in sync with `package.json`. Host-based
  suites run against real VS Code stable 1.136.1 instead of
  silently skipping.

## [0.7.5] — 2026-09-07

### Added

- **MCP server-level tool discovery.** Three lightweight invoker
  tools — `mcp_list_servers`, `mcp_list_tools`, and `mcp_load` — are
  now always in the wire alongside the rolling-LRU MCP tools. The
  model can call `mcp_list_servers` to discover which MCP servers
  are currently loaded, `mcp_list_tools({ server })` to enumerate the
  tool names for one server, and `mcp_load({ tool, input })` to invoke
  an MCP tool that is not currently in the always-included set. The
  LRU is bypassed for the duration of a session: a tool the model
  has successfully invoked via `mcp_load` joins the recency-tracked
  set and stays in the wire for subsequent turns. This is the
  primary path for the model to call MCP tools that were dropped
  from the rolling cap — without it, the model had no discovery
  mechanism beyond the small always-included subset.

- **`mcp_load` invokes via the host's `vscode.lm.invokeTool`.** The
  adapter wires `mcp_load`'s `invoke` handler to the host's MCP
  tool registry using the same dispatch path VS Code uses for any
  other tool call. The `mcp_load` invoker does not need a chat-
  participant `toolInvocationToken`; the host accepts a plain
  invocation outside the chat-participant API. The result is
  rendered as a structured text envelope so the model can read
  the tool's output verbatim.

- **MCP server prefix parsing.** VS Code's MCP integration names
  every MCP tool `mcp_<server>_<tool>` where the server segment
  is a single snake*case token (e.g. `github`, `clickup`,
  `weather`) and the tool is the remainder (which may itself
  contain underscores, e.g. `add_comment_to_pending_review`).
  `parseMcpName` in `src/lib/domain/mcp-search-tools.ts` splits
  on the FIRST underscore after `mcp*`, so `mcp_github_list_issues`correctly resolves to`server: "github", tool: "list_issues"`.
  This matches the live tool names in the production log and
  avoids the false split that would happen with a last-underscore
  heuristic.

# Changelog

All notable changes to Mighty Max are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/) and the
project adheres to [Semantic Versioning](https://semver.org/).

## [0.7.4] — 2026-09-04

### Added

- **Reserved MCP tools setting.** A new
  `mightyMax.reservedMcpTools` setting lets users pin a list of
  MCP server prefixes (default: `["mcp_github_"]`) that always
  stay in the wire payload on every request, regardless of
  recent usage. The default is a broad prefix that pins every
  tool any GitHub MCP server exposes — the official
  `github-mcp-server`, community variants, and forks all land
  in the `mcp_github_<...>` namespace, so a single entry covers
  them all. Each entry costs one slot of the MCP cap (see
  below), so the rolling LRU fills whatever's left. The
  chat-provider logs a warning if the reserved list alone
  exceeds the cap.
- **Rolling LRU of recently-used MCP tools.** A new
  `mightyMax.mcpMaxTools` setting (default 60) caps the MCP
  subset of the wire payload. The chat-provider maintains a
  per-tool recency tracker: tools the model has called in
  this session stay in the wire permanently, new tools
  displace unused ones on a recency-ordered first-in basis, and
  tools the user uninstalls are pruned from the tracker at the
  start of the next turn. The user can curate the list via
  the new "Mighty Max: Manage MCP reserved tools" command
  (also reachable from `Mighty Max: Manage` → Settings
  submenu), which shows the platform's uneditable tools
  (`copilot_*`, `run_in_terminal`, `apply_patch`, `grep_search`,
  `file_search`, `semantic_search`) above the editable
  reserved list, with a $(check) / $(warning) status per
  entry to surface typos and uninstalled servers.
- **VS Code 1.97+ command auto-discovery.** Removed the
  deprecated `managementCommand` field from the
  `languageModelChatProviders` contribution; the manage
  command is now discovered from the top-level
  `contributes.commands` palette, matching VS Code's
  replacement convention.

## [0.7.3] — 2026-09-03

### Fixed

- **Empty "thought bubble" boxes stacked on top of M3 reasoning
  blocks.** Anthropic M3 sends the cryptographic `signature_delta`
  as its own stream chunk sometimes, separate from the paired
  `thinking_delta`. The previous behaviour forwarded that as an
  empty `LanguageModelThinkingPart` to the chat widget, which
  VS Code 1.128+ rendered as a zero-height collapsible box.
  Once an agent loop spanned many tool rounds and the signature
  fired per round, the chat window filled with empty boxes
  alongside the actual thinking. The signature now stays in the
  LRU replay accumulator only — the chat widget never sees it
  as a separate part, and Anthropic's next request still carries
  it for reasoning replay. (Commit `cde0b9d`.)

- **Tool-result truncation threw away the failure summary.**
  `truncateToolResults` kept the first 4 K characters of an
  oversized tool result and discarded the rest. For
  `run_in_terminal` that meant compile errors and test failure
  summaries — which live at the END of the output — were
  silently discarded once a tool result exceeded the cap. Same
  shape problem for `fetch_webpage` (conclusion at the bottom)
  and `read_file` (EOF signature at the bottom). Truncation now
  splits 50/50 between head and tail; same character budget,
  both ends preserved. The model now sees the tail of an
  oversized terminal output and can react to the failure
  instead of hallucinating one. (Commit `b88c560`.)

- **Spurious `empty assistant text part dropped` warnings on
  every turn.** VS Code emits `LanguageModelTextPart('')` for any
  assistant turn that produced only thinking or only tool
  calls — the visible text slot is empty by design. The mapper
  re-emitted one `anthropic: empty assistant text part dropped`
  warning per historical assistant message on every request,
  generating up to 23 identical noise lines in the Mighty Max
  output channel during long agent loops. Empty text parts are
  now dropped at the `vscodeToDomainMessage` boundary so the
  mapper never sees them; the warning surface stays reserved
  for genuinely malformed content. (Commit `a817e96`.)

## [0.7.2] — 2026-08-22

### Fixed

- **Fresh VS Code windows could stall on the first chat turn with no
  error.** The native M3 token-count request added in 0.7.0 made a raw
  network call with no timeout. If MiniMax's `/messages/count_tokens`
  endpoint stalled, the request never returned, permanently holding a
  concurrency-control permit that a real completion request then queued
  behind forever — with nothing to log or surface, since nothing ever
  failed. `countTokens` now uses the same first-byte watchdog as
  streaming completions, so a non-responding server is cut loose after
  a bounded timeout and the chat provider falls back to its heuristic
  token estimate instead of hanging.

- **Native token counting could starve real completions and surface
  429s.** VS Code calls `provideTokenCount` very frequently while the
  chat UI is composing a prompt, and the per-request cache added in
  0.7.0 did nothing to reduce that traffic because the composed text
  changes on every keystroke. In practice this meant a live network
  request to MiniMax on nearly every UI update, competing with the
  actual completion request for the same per-key rate-limit budget and
  occasionally causing genuine `429` failures on real chat turns. A 2
  second floor between real native token-count network attempts now
  keeps this traffic in line with pre-0.7.0 behavior; probes inside the
  floor fall back to the local heuristic, matching what the extension
  did before native counting existed.

## [0.7.1] — 2026-08-21

### Changed

- **Developer toolchain maintenance.** Updated `@types/node` to
  26.2.0, esbuild to 0.28.2, ESLint to 10.8.1, Mocha to 11.8.0,
  Prettier to 3.9.6, and `typescript-eslint` to 8.67.0. The
  repository retains the 0.7.0-compatible `@vscode/test-cli` 0.0.15
  and `@vscode/test-electron` 3.1.0 pair that supports current VS
  Code test hosts on macOS.

- **Pinned CI action maintenance.** Updated every `actions/checkout`
  workflow pin from v7.0.0 to v7.0.1, retaining full-commit-SHA
  pinning across CI, security, dependency review, scorecard, and
  release workflows.

- **Transitive dependency refresh.** Updated lockfile-resolved
  `fast-uri` to 3.1.5 and `undici` to 7.29.0.

### Security

- **js-yaml 4.3.1.** Updated the lockfile resolution from 4.3.0 to
  4.3.1, which includes the upstream quadratic-complexity fix for
  duplicate `!!omap` key detection.

### Notes

- This is a maintenance-only patch release. There are no changes to
  the MiniMax Copilot Chat provider's user-facing behavior or
  configuration surface.

## [0.7.0] — 2026-08-21

### Added

- **Native MiniMax M3 token counting.** The Copilot Chat provider
  now uses MiniMax's Anthropic-compatible token-count endpoint for
  M3 prompts when it is available. Results are cached for 30 seconds,
  concurrent matching requests are coalesced, and a local heuristic
  preserves context estimates if the native endpoint, selected key,
  or response is unavailable. The new
  `mightyMax.enableNativeTokenCounting` setting defaults to `true`.

- **Configurable M3 thinking.** `mightyMax.m3ThinkingMode` now
  lets users choose MiniMax M3's `adaptive` thinking (the default)
  or `disabled` thinking for more direct, lower-latency responses.
  The setting is read on each request, so a configuration change does
  not require an extension-host restart.

- **Configurable tool-result budget.**
  `mightyMax.toolResultMaxChars` controls the maximum retained
  characters for each tool result included in the next MiniMax
  request. It defaults to 4,096 characters and accepts values from
  512 through 65,536, preserving a clear truncation marker when a
  result is shortened.

- **Video input mapping for M3.** Supported VS Code video data parts
  are now serialized for MiniMax M3 alongside existing text and image
  content. MP4, WebM, QuickTime, and MPEG are accepted for inline
  input; empty, unsupported, and oversized attachments are skipped
  with a structured mapping warning instead of aborting the turn.

- **Integration diagnostics.** The new **Mighty Max: Show Integration
  Diagnostics** command reports the configured endpoint origin,
  host thinking support, model count, safe key-health state, and the
  active MiniMax settings. It never displays API-key values,
  authorization headers, or prompt content.

- **Per-turn MiniMax usage in the Flight Deck.** When MiniMax returns
  usage metadata, the status-bar tooltip now displays the final input,
  output, prompt-cache read, and prompt-cache write token figures for
  the most recent turn. This operational telemetry is held only in
  memory and does not trigger another quota request.

### Changed

- **Multi-key labels are fully wired into the live extension.** The
  existing Rename action in **Mighty Max: Manage → Manage keys** now
  persists non-secret slot labels in global state and refreshes the
  Flight Deck immediately. Labels survive extension-host restarts and
  make stored keys easier to distinguish in multi-key setups.

- **Provider management integration.** The extension now declares
  **Mighty Max: Manage** as its standard Copilot Chat provider
  management command, making the existing key and configuration flow
  discoverable through the host's provider surface.

### Notes

- Release preflight is clean: TypeScript type checking, ESLint,
  extension-host unit tests, VSIX packaging, archive-integrity checks,
  and the production dependency audit all pass. The packaged manifest
  includes the new command and configuration contributions.

- A live MiniMax M3 smoke test with a non-production key remains the
  final release-publication gate for validating the provider endpoint,
  native token-count behavior, and video input against the live API.

## [0.6.1] — 2026-07-26

### Fixed

- **Flight-deck tooltip layout.** The status-bar tooltip joined its
  lines with a plain `\n`, which VS Code's markdown renderer treats
  as a soft break and collapses to a space — the whole dashboard
  reflowed into one long paragraph instead of rendering as separate
  lines. Lines are now joined with a real markdown hard break.

- **Pasted images weren't reaching MiniMax.** A pasted/attached
  image in chat arrives as a `LanguageModelDataPart`, but the
  VS Code → domain message converter only recognized text, tool-call,
  and tool-result parts, so images were silently dropped before the
  request ever left the extension — despite the wire layer already
  supporting image content. Images are now forwarded as domain
  `image` content parts.

- **Documentation gap.** The README settings table and multi-key
  management section, added during 0.6.0 development, had not
  actually been committed. Backfilled here.

## [0.6.0] — 2026-07-26

### Added

- **Flight-deck key management UX.** The manage command is now
  organised around an aviator/flight-deck theme that matches the
  existing mascot brand. The main menu collapsed from 6 items to
  3 CTAs (Add or rotate key / Manage keys / Settings) sitting
  under a non-selectable status header at the top. The 10-item
  "Manage API keys" submenu was replaced by a per-slot view —
  one row per stored slot, tapping a row opens a per-slot action
  sheet (Set / Test / Clear / Make active / Rename). User-chosen
  slot labels persist across restarts in `globalState`. The
  primary CTA flips to "⚠ Rotate to a healthy key" when the
  active slot is in cooldown.

- **Status-bar flight-deck dashboard.** The status-bar item now
  carries a 5-section markdown tooltip: per-slot health (● / ★ /
  ○ cooldown Ns) → auto-rotation toggle → most-recent fallback
  with relative-ago math → Token Plan bars (5h window / Weekly) →
  refresh time. The item text gets a `$(error)` codicon suffix
  when the active slot is in cooldown, so the failure mode is
  visible at a glance without hovering. The new public helper
  `cooldownRemainingMs` in `src/lib/domain/key-pool.ts` powers
  the per-slot remaining-cooldown math deterministically.

- **In-app auto-rotation toggle.** A new "Auto-rotate" row in
  the Settings submenu inverts the `mightyMax.enableAutoKeyRotation`
  setting without restarting the host. `fireChange()` is called
  so the picker refreshes on the next render. Default `true`
  (preserves the T25 transparent-fallback behaviour).

- **TDD test sweep (T33).** Eight new tests close gaps in the
  rotation matrix and per-slot view acceptance criteria that the
  original T27/T31 implementations didn't pin explicitly: http
  5xx fallback, no-promote under disabled rotation, no-markFailed
  for rate-limit/network/http under disabled rotation, all-on-
  cooldown rendering, three-key mixed-health dot matrix, empty /
  single-key / two-key row counts, and Rename persistence.

- **Image-attachment workflow helper (T34).** A new
  `scripts/dump-image-references.cjs` lists every image file
  under `tmp/` (sorted by mtime, filtered to the same MIME set
  the T04 mapper accepts) so the agent and the user can see what
  visual references are available at the start of a session. A
  companion doc (`docs/dev/agent-prompts.md`, gitignored) and an
  AGENTS.md one-liner rule pin the convention: drop images into
  `tmp/<descriptive-name>.png` and reference the path, because
  in-prompt image attachments are visible to the user in the
  chat UI but not propagated to the executing subagent.

### Changed

- **Multi-key rotation is now sticky.** When the active key is
  rejected (any failure kind, not just auth) and the
  chat-provider falls back to a healthy slot, the fallback
  winner is promoted to active via `setActiveSlot(pick.slot)` so
  the next turn hits it instead of reverting to the failed slot.
  The `KeyProvider` port now exposes `recordFallback(slot,
fellBackFrom, atMs)` and `readonly lastFallback` so the
  status-bar dashboard can surface the most-recent fallback.

- **Rotation cover is wider.** `markFailed` now fires for any
  `MiniMaxClientErrorKind` (rate-limit / network / http / parse
  / abandoned / stall) by collapsing the wider kind union onto
  the key-pool's `FailureKind` via a small `mapErrorKindToFailureKind`
  helper. Rate-limit / network / http 5xx now trigger transparent
  fallback when auto-rotation is enabled (previously only auth
  did).

- **Auto-rotation-off is clean.** With the toggle off: auth
  failures surface the actionable "Manage command" hint;
  rate-limit / network / http / parse / abandoned / stall surface
  their raw `MiniMaxClientError` envelope so the user keeps
  full manual control and sees the exact upstream error message.
  No silent retries, no sticky promotion under disabled rotation.

- **Status-bar tooltip was rewritten.** The single-line usage
  summary was replaced by the 5-section dashboard above. The
  background-color tint still flips at 80% (warning) / 100%
  (error) on the headline percentage.

### Notes

- Total tests: **553** test cases pass across three layers
  (392 node + 161 vscode-stub + 15 vscode-host under
  `@vscode/test-cli --label unit`). Preflight is clean:
  `typecheck` (no errors), `lint --max-warnings 0` (no
  warnings), `npm run package` produces a valid 34.9 MB .vsix
  (975 files). No new production dependencies.

## [0.5.1] — 2026-07-22

### Fixed

- **Issue #46 — usage is now surfaced as a `LanguageModelDataPart`
  with the `'usage'` MIME type on every stream.** VS Code's
  built-in Copilot BYOK providers (Anthropic, Gemini, OpenAI
  native) all emit their usage telemetry this way; we're matching
  that convention. Note that as of VS Code 1.125 the public
  `LanguageModelChatProvider` API does NOT give third-party
  providers a direct path to the chat-widget's context-usage
  gauge — that widget reads `response.usage`, which is populated
  only by the `vscode.chat` participant API's `stream.usage()`.
  Emitting the data part future-proofs us for any host that
  decodes it natively, makes the usage visible to other
  extensions consuming our response stream, and round-trips
  cleanly with Copilot's BYOK wrappers if we ever get loaded
  inside such a host.

  The root cause (`ExtensionContributedChatEndpoint` hardcoding
  zero usage for non-Copilot vendors) is a known VS Code
  limitation tracked at
  [microsoft/vscode#314722](https://github.com/microsoft/vscode/issues/314722)
  (open) and
  [microsoft/vscode#309207](https://github.com/microsoft/vscode/issues/309207)
  (closed as duplicate; contains the most up-voted proposed
  fix). Until VS Code adds a native decode for provider-stream
  usage data parts, third-party `LanguageModelChatProvider`
  extensions cannot make the chat widget show real numbers —
  see also
  [microsoft/vscode#293085](https://github.com/microsoft/vscode/issues/293085).

- **`provideTokenCount` is now defensive.** VS Code's chat host
  silently swallows exceptions from `provideTokenCount` and
  surfaces 0 to every consumer, so any typo, missing part-type
  branch, or catalog lookup failure used to under-report the
  context window. The whole body is wrapped in `try`/`catch`
  with a fallback to 1 (and a structured `warn` log) — and
  `extractMessageText` itself now ignores unknown part types
  (image data parts, future VS Code additions) and tolerates a
  circular `JSON.stringify` on tool-call input instead of
  throwing. Empty input returns exactly 0 (it never contributed
  any tokens). The M3 family now uses a `chars / 3.7` heuristic
  and the OpenAI families a `chars / 4` heuristic, matching the
  convention used by opencode, llama.vscode, and most BYOK
  providers.

## [0.5.0] — 2026-07-21

### Added

- **Multi-key storage and rotation (T25).** Users can now store up
  to three independent MiniMax API keys (one per "slot") and pick
  which is the active one. The "Manage API keys" submenu in the
  manage command offers:

  - **View** — slot-level status (stored / healthy / active / cooldown)
  - **Set key 1/2/3** — store a new key on a specific slot,
    validated against `/v1/models` like the existing flow
  - **Clear key 1/2/3** — remove a specific slot
  - **Active slot** — switch the preferred pick between stored
    slots
  - **Test all stored keys** — run the connectivity test against
    each stored slot in turn

  Existing single-key users are unaffected: the original `apiKey`
  secret continues to be slot 1, no migration required.

- **Transparent fallback on auth failures (T25).** When the
  active key is rejected by MiniMax (401/403), the chat-provider
  marks that slot unhealthy for 60 seconds and transparently
  retries the request with the next healthy stored key. The
  in-memory cooldown is per-failure-kind:

  | Failure kind       | Cooldown |
  | ------------------ | -------- |
  | `auth` (401/403)   | 60 s     |
  | `rate-limit` (429) | 30 s     |
  | `http` (5xx)       | 15 s     |
  | `network`          | 10 s     |
  | other              | 5 s      |

  When every stored slot is in cooldown, the request fails with a
  user-facing hint that points at the manage command. Non-auth
  errors (rate-limit / network / http) are not used as a fallback
  signal — those are not credential problems and the transport's
  own retry budget already exhausted itself.

- **Port + adapter for `KeyProvider`** (src/ports/key-provider.ts,
  src/adapters/key-provider.ts) and a pure domain layer
  (src/lib/domain/key-pool.ts) for the rotation logic. The domain
  is I/O-free and is exhaustively unit-tested in isolation
  (16 cases). The adapter wires the domain over
  `vscode.SecretStorage` + `vscode.Memento`. Tests use a small
  `makeTestKeyProvider` double in `src/test-helpers/` that wraps
  an in-memory `SecretStore`.

- **Status bar shows the active slot.** The Token Plan tooltip
  now starts with "Showing usage for slot N" so the user can tell
  which key the indicator reflects.

- **Settings toggle: `mightyMax.enableAutoKeyRotation`** (boolean,
  default `true`). When enabled, transparent fallback on auth
  failure kicks in (the chat-provider marks the failing slot
  unhealthy and retries with the next healthy stored key). When
  disabled, the auth error surfaces to chat immediately and the
  user must change keys manually via `Mighty Max: Manage` →
  `Manage API keys` → `Active slot`. The `markFailed` cooldown
  bookkeeping is gated on the same setting — when auto-rotation
  is off, no slot enters cooldown, so toggling the setting back
  on does not require a restart. The setting is read fresh on
  every request, so flipping it mid-session takes effect on the
  next call.

## [0.4.0] — 2026-07-20

### Changed (breaking)

- **`engines.vscode` is now `^1.125.0` (was `^1.109.0`).** VS Code
  1.109, 1.110, 1.111, 1.112, 1.113, 1.114, 1.115, 1.116, 1.117,
  1.118, 1.119, 1.120, 1.121, 1.122, 1.123, and 1.124 are no longer
  supported (the 15 stable releases between 1.109.0 on 2026-02-04
  and 1.125.0 on 2026-06-17). VS Code's extension-host gate enforces
  this strictly — once this VSIX ships, users on those versions
  will see a "this extension is not compatible with your VS Code"
  notice until they update. Recommended release-note line: "VS Code
  1.125 is now the minimum supported version."

- **`@types/vscode` is now `1.125.0` (was `1.109.0`).** Lifted to
  match the engine floor so the project compiles against the current
  VS Code API surface. No source changes were needed — the 16 minor
  versions of API additions between 1.109 and 1.125 do not touch any
  VS Code surface area Mighty Max uses (`LanguageModelChatProvider`,
  `workspace`, `window`, `commands`, `secrets`, `env`,
  `LogOutputChannel`).

### Changed

- **`typescript-eslint` is now `8.64.0` (was `8.12.2`).** Seven
  months of rule improvements, plus the lint findings the new rule
  set surfaces:

  - `LoggerAdapter.error()` now renders unknown thrown values
    through a typed `toStringifiableError(value)` helper that
    surfaces `Error.message`, passes primitives through `String(...)`,
    and JSON-stringifies structured payloads. The previous
    `error instanceof Error ? error : String(error)` form would
    render plain-object payloads as `'[object Object]'`. The same
    escape is applied in the API-key-leak assertion in the
    log-redaction test so the substring check still flattens the
    buffer to text without losing structured detail.
  - 65 redundant `as` casts across the catalog, domain helpers,
    provider tests, and the transport test harness were removed
    via `eslint --fix`. None were load-bearing — the surrounding
    type already widened or the receiver signature already accepted
    the original type.

- **CI now runs on `actions/checkout@7.0.0` and
  `actions/setup-node@7.0.0`** (were 6.0.3 and 6.4.0). `setup-node`
  v7 migrates the action itself to ESM, adds `cache-primary-key`
  and `cache-matched-key` outputs, and removes the dummy
  `NODE_AUTH_TOKEN` export.

- **Developer tooling updated:** `@vscode/test-cli` 0.0.10 → 0.0.15,
  `prettier` 3.3.3 → 3.9.5, `rimraf` 6.0.1 → 6.1.3. None of these
  ship to end users; they keep the dev environment on current majors.

### Fixed

- **Mid-stream stalls no longer drop otherwise-successful requests.**
  The Anthropic transport's retry gate tracked bytes (`sawAnyEvent`)
  rather than delivered records, so SSE keep-alives (ping /
  `message_start` / no-choices records that yield nothing to the
  consumer) were indistinguishable from a truly empty stream — and
  a perfectly safe retry would never fire. A new `deliveredAnyEvent`
  flag is set at the actual yield site; the retry driver and the
  empty-stream abandonment branch both gate on it. Keep-alive-only
  stalls and clean ends now re-issue transparently; anything after a
  delivered event still surfaces as before.

- **Failed attempts no longer log "request complete" in their
  `finally`.** A stalled request used to emit slow-warning →
  "complete" → error back to back, which made the `complete` line
  useless as a diagnostic. Failed attempts now log "MiniMax request
  did not complete" with `sawAnyEvent` / `deliveredAnyEvent` /
  `aborted` flags, so the `complete` line is again a reliable
  success indicator.

- **Message-mapping warnings are deduplicated in the chat-provider
  log channel.** A long history re-maps in full every request, so
  one structural quirk could repeat per historical message
  (observed: ~100 identical "empty assistant text part dropped"
  lines per request on a 300-message chat). A new
  `countMessageMappingErrors` collapses identical warnings into a
  single line with a count. The original warning payload is
  preserved verbatim in the structured log.

- **`node:test` suites no longer silently skip under the VS Code
  test harness.** Nearly every test file registered with
  `node:test`, but `@vscode/test-cli` only awaits *Mocha's*
  completion before tearing down the extension host — so slow
  `node:test` suites raced the teardown and lost: `chat-provider`,
  `stream-pump`, and the standalone `tool-filtering` label reported
  `0 passing`, exit 0, without executing a single test — in CI
  too. Test files now use Mocha BDD globals so Mocha owns the
  full suite tree; pure node:test files (no `vscode` import) run
  via a new `scripts/run-node-tests.cjs` with per-file process
  isolation, and vscode-importing files run via a stub. Three
  new `npm run test:unit:node` / `test:unit:vscode-stub` /
  `test-cli --label` profiles chain ahead of the host-based
  label in `npm test` and `npm run test:unit`. Full suite:
  4 (agent-harness) + 2 (thinking-passback) + 36 + 1 pending
  (integration) + 292 (node-tests) + 110 (vscode-stub) — all
  passing.

## [0.3.4] — 2026-07-17

### Fixed

- **Copilot cache-breakpoint metadata no longer leaks into
  model-visible tool output.** VS Code's built-in Copilot extension
  stamps prompt-cache breakpoints into provider messages as
  `LanguageModelDataPart(encode("ephemeral"), "cache_control")` —
  including inside tool-result content arrays. The chat-provider's
  tool-result normalization JSON-stringified every non-text piece,
  so those breakpoints surfaced to the model as
  `{"mimeType":"cache_control","data":{"0":101,...}}` byte-map
  text, which models read as a prompt-injection attempt.
  `vscodeToDomainMessage` now intercepts data-part-shaped pieces
  before the stringify fallback: provider-directed metadata mimes
  (`cache_control`, `stateful_marker`, `thinking`,
  `context_management`, `phase_data`, `usage`) are dropped (Mighty
  Max computes its own cache markers), textual payloads (`text/*`,
  JSON) are decoded to real text, and binary payloads collapse to a
  short `[tool result data omitted: <mime>, N bytes]` marker.
  Three regression tests cover the new paths.

- **`node:test` suites no longer silently skip under the VS Code
  test harness.** Nearly every test file registers with `node:test`,
  but `@vscode/test-cli` only awaits *Mocha's* completion before
  tearing down the extension host — so slow `node:test` suites
  raced the teardown and lost: `chat-provider.test.js` and
  `stream-pump.test.js` (unit label) and the entire standalone
  `tool-filtering` label reported `0 passing`, exit 0, without
  executing a single test — in CI too. Those files now run to
  completion under plain Node via a checked-in `vscode` stub
  (`scripts/vscode-stub.cjs` + `scripts/run-vscode-stub-tests.cjs`),
  wired into `npm test` ahead of the host-based labels, and a
  deliberately broken assertion is proven to fail the build. The
  racing globs/labels were removed from `.vscode-test.mjs` with
  in-place rationale; `tool-filtering` keeps its real-host coverage
  via the `integration` label.

- **Local development configuration no longer leaks into manually
  packaged VSIX files.** VSCE uses `.vscodeignore` instead of Git's
  ignore rules when both are present, allowing ignored `.mcp.json`
  and `opencode.json` files—including machine-specific tool paths—to
  enter local packages. Both files and placeholder `.gitkeep` files
  are now explicitly excluded from release artifacts.

## [0.3.3] — 2026-07-16

### Fixed

- **Marketplace listing now points at the correct repository.** Three
  files previously carried the original `mighty-max` repo name in
  their GitHub URLs while the actual repo lives at
  `greysquirr3l/mightymax-vscode`. As a result, the Marketplace
  right-rail **Source / Repository** and **Report an issue** links,
  the GitHub Releases link from the README, and the private security
  advisory form all 404'd for users coming from either store:

  - `package.json` → `repository.url` is now
    `https://github.com/greysquirr3l/mightymax-vscode.git`, so the
    next published VSIX renders correct repo metadata.
  - `README.md` GitHub Releases link fixed
    (`mighty-max/releases` → `mightymax-vscode/releases`).
  - `SECURITY.md` private advisory reporting link fixed
    (`mighty-max/security/advisories/new` →
    `mightymax-vscode/security/advisories/new`).

### Removed

- **Open VSX install references scrubbed from the README.** The
  Open VSX listing (`open-vsx.org/extension/greysquirr3l/mighty-max`)
  is not maintained alongside the Marketplace release, so the
  "or [Open VSX](...)" alternative on the Marketplace install
  paragraph is removed. The `OVSX_PAT` workflow step in
  `.github/workflows/release.yml` remains a no-op against the
  empty secret — re-enabling it later only requires dropping a
  token into the secret, no workflow change.

## [0.3.2] — 2026-07-16

### Fixed

- **Server-terminated connections (`TypeError: terminated`) are now
  retried.** When the MiniMax server closes the socket mid-request —
  observed 2026-07-16 on a large (352-message) request, surfacing as
  `MiniMax API error (network): terminated` with zero retries — the
  failure now engages the transport's existing retry machinery:

  - `isRetriableNetworkError` walks the error's `cause` chain, so
    undici's `TypeError: terminated` / `fetch failed` wrappers (which
    carry the socket-level `ECONNRESET` / `UND_ERR_SOCKET` code on
    `.cause`, never on the thrown error itself) are recognized as
    transient. Bare `terminated` errors with no cause are matched by
    message.
  - The SSE parsers mark mid-stream network failures `retriable`, so
    a body that errors before delivering any event is re-issued
    transparently by the before-first-event retry driver — the branch
    the 0.2.5 watchdog work documented but never actually reached.
    Post-first-event terminations still surface immediately (a retry
    would duplicate delivered content).
  - The chat error for `network` failures now explains that the
    connection dropped and safe retries were exhausted, instead of
    the bare `MiniMax API error (network): terminated` envelope.

  Four-test regression suite in `transport.test.ts`
  ("server-terminated connections").

## [0.3.1] — 2026-07-16

### Fixed

- **Provider manifest no longer uses the deprecated `managementCommand`
  property.** VS Code 1.109+ flags
  `contributes.languageModelChatProviders[*].managementCommand` with
  `"The managementCommand property is deprecated and will be removed in
a future release. Use the new configuration property instead."` —
  the picker gear icon now renders against the new
  `configuration.properties` schema:

  ```jsonc
  "languageModelChatProviders": [
    {
      "vendor": "minimax",
      "displayName": "Mighty Max (MiniMax)",
      "configuration": {
        "properties": {
          "apiKey": {
            "type": "string",
            "secret": true,
            "description": "MiniMax API key. Stored in SecretStorage by the `Mighty Max: Manage MiniMax` command. Required for the model picker to surface this vendor."
          }
        }
      }
    }
  ]
  ```

  The `mightyMax.manage` command (which writes the key to SecretStorage)
  remains registered and is still the only authoritative write path;
  the picker now opens the same surface via the gear icon. The
  `secret: true` flag tells VS Code to back the value with
  SecretStorage rather than `settings.json`.

## [0.3.0] — 2026-07-16

### Bundled chat customizations (Phase 8)

Mighty Max is no longer just a BYOK model provider — it ships its own
custom agents, slash commands, and Agent Skills inside the `.vsix`.
VS Code surfaces them in Copilot Chat next to user/workspace ones.

- **Engine floor bumped** to `^1.109.0` (`@types/vscode` bumped in
  lockstep). On older VS Code the agents are silently absent and the
  MiniMax models keep working — VS Code ignores unknown contribution
  points.
- **Two custom agents**, surfaced in the chat agents dropdown:
  - **`max-planner`** — read-only implementation planner pinned to
    MiniMax M3. Plan before the first tool call; never edits files or
    runs commands. Bundled under `chat/agents/max-planner.agent.md`.
  - **`max-review`** — maintainer-grade code review pinned to M3.
    Read-only (`changes` + search/read tools only), `>=80%`-confidence
    rule, hard cap of 10 findings per review, structured
    `Critical / Suggestions / Good practices` output with an
    `APPROVE` / `APPROVE WITH NITS` / `REQUEST CHANGES` verdict line.
    A skill dispatch table maps file globs to the 12 review skills
    (next bullet). Bundled under `chat/agents/max-review.agent.md`.
- **One slash command**: `/review-code` (focus =
  `security` / `correctness` / `performance` / omitted). Invokes
  `max-review` against the pending changes, or the file open in the
  editor if there are no changes. Bundled under
  `chat/prompts/review-code.prompt.md`.
- **Twelve review skills**, loaded on demand by `max-review` when the
  diff's file globs match a skill's `description`. Skills live at
  `chat/skills/<name>/SKILL.md`; each has a checklist plus tiny
  `WRONG` -> `RIGHT` examples that match the agent's `>=80%`-confidence
  bar:
  - 10 language / platform skills: `code-review-dotnet`,
    `code-review-rust`, `code-review-go`, `code-review-typescript`,
    `code-review-python`, `code-review-kotlin`, `code-review-swift`,
    `code-review-powershell`, `code-review-bash`,
    `code-review-github-actions`.
  - 2 security skills: `owasp-top-10-2025` and
    `owasp-api-security-2023`, each covering all 10 list items by ID.
- **Deliberately absent**: `chatInstructions`. A model-provider
  extension silently injecting prompt text into every user's chat
  requests is intrusive. The agents + prompts + skills system is
  opt-in (you pick `max-planner` from the dropdown) and every shipped
  prompt is auditable in the file.

### Plumbing

- New pure-domain module `src/lib/domain/chat-assets.ts` —
  flat-keyword markdown-frontmatter parser plus per-asset validators
  (`validateAgentFrontmatter`, `validatePromptFrontmatter`,
  `validateSkillFrontmatter`) returning typed error lists with
  discriminated `code` fields (mirrors `CatalogValidationError`).
  Zero `vscode` / HTTP imports; the `no-vscode` invariant test
  enforces purity.
- New unit suite `src/lib/chat-assets.test.ts` — parser round-trips,
  each validator's per-rule happy + failure paths, including the
  skill `name === parentDirName` invariant.
- New manifest consistency test `src/lib/chat-assets-manifest.test.ts`
  — walks the on-disk `chat/` tree and asserts (a) every contributed
  path exists, (b) every `*.agent.md` / `*.prompt.md` / `SKILL.md`
  is contributed (no orphans), (c) every file passes its validator,
  (d) `max-review`'s dispatch table names all 12 T25 skill
  directories verbatim, (e) both OWASP skill bodies cover A01-A10 /
  API1-API10.
- `.vscodeignore` allow list gains `!chat/**/*.md` so the bundled
  agent / prompt / skill markdown ships in the `.vsix`.
- `README.md` gains a "Bundled agents and skills" section
  documenting every shipped asset and the no-`chatInstructions`
  decision.

## [0.2.5] — 2026-07-14

Stall watchdogs in `MiniMaxClientAdapter`. A MiniMax server that
accepted the connection but never sent response headers — or held an
open stream and went silent — previously threw nothing: `fetch` /
`reader.read()` stayed pending forever, the retry machinery never
engaged, and the request hung until the user cancelled (observed
2026-07-13: two requests sat 80s/53s with zero response). Two
watchdogs close the gap:

- **First-byte timeout** (`mightyMax.firstByteTimeoutMs`, default
  45s): no response headers within the budget aborts the attempt and
  retries with backoff; an exhausted budget surfaces a new
  `MiniMaxClientError` kind, `stall`.
- **Idle timeout** (`mightyMax.idleTimeoutMs`, default 60s): no bytes
  on an open stream within the budget cuts the connection with
  `stall`. Silence *before* the first delivered event is re-issued
  transparently (the consumer saw nothing); silence after surfaces a
  user-facing chat error, since re-issuing would duplicate delivered
  content. The watchdog measures gaps between bytes, never total
  elapsed time — long requests with a flowing stream are never cut.

The before-first-event retry driver also re-issues streams that
terminate without delivering any event (previously a dead-end
`network` error marked retriable but never retried). Both settings
are read per request, so changes apply without reloading the window.
A six-test watchdog regression suite pins the behavior, including a
caller-abort-races-watchdog case and a flowing-stream-is-never-cut
case.

## [0.2.4] — 2026-07-13

Permit-lifecycle fix in `MiniMaxTransportAdapter`. Closes a deadlock
that surfaced once a session hit `maxConcurrentRequests` (4) in-flight
completions: every success path leaked a semaphore permit, and every
queue handoff destroyed another. Simple prompts stayed under the cap
until the next extension-host restart; complex prompts (anything that
spun up a tool loop) hit the cap and every later request then sat in
`acquire()` until it aborted with `"request aborted while waiting for
semaphore"`. The fix replaces the implicit release with
`try`/`finally` around an extracted `runCompletion`, mints idempotent
per-acquire release tokens so a stray double-release can never inflate
the cap, and treats a waiter handoff as a transfer rather than a
release. A new permit-lifecycle regression suite in
`src/adapters/transport.test.ts` pins the three scenarios that used
to deadlock (sequential completions at capacity 1, queued-waiter
handoff plus a third request, abort while queued) with explicit
timeouts so the old code fails the suite instead of hanging.

### Fixed

- **Semaphore permit leak in `MiniMaxTransportAdapter`**: every
  successful `streamCompletion` leaked one concurrency permit, and
  every queued-waiter handoff destroyed another. After
  `maxConcurrentRequests` (4) completions the transport deadlocked;
  later requests sat in `acquire()` until their signal aborted with
  `"request aborted while waiting for semaphore"`. Complex prompts
  hit the cap inside one tool loop; simple prompts stayed under it
  until the next extension-host restart.
  - The request body is now extracted to `runCompletion` and wrapped
    in `try`/`finally`, so the permit is released exactly once on
    every exit path — including the caller abandoning the generator
    mid-stream.
  - Each `acquire()` mints an idempotent release token, so a stray
    double-release can never inflate the cap.
  - Direct waiter handoff leaves the permit count untouched — a
    handoff is a transfer, not a release.
  - New permit-lifecycle regression suite in
    `src/adapters/transport.test.ts` pins sequential completions at
    capacity 1, queued-waiter handoff plus a third request, and
    abort-while-queued, with explicit timeouts so the old code fails
    instead of hanging.

## [0.2.3] — 2026-07-10

T27 — Token Plan usage indicator. Surfaces the MiniMax Token Plan
quota bar as a right-side status-bar item backed by a typed error
model, so PAYG keys and network failures stay neutral instead of
flashing red. Closes the visibility gap between the console and the
extension: until now, the user had to open
`platform.minimax.io` in a browser to see how much plan they had
left.

### Added

- **Status-bar item**: a right-side `$(mightymax-head)` glyph (the
  aviator packed as a PUA codepoint in `assets/fonts/mightymax.woff`)
  showing the binding constraint across the 5-hour and weekly
  Token Plan windows. Neutral at 0–79%, warning tint past 80%,
  error tint at 100%. Polls `GET https://www.minimax.io/v1/token_plan/remains`
  every 5 minutes; refreshes out-of-band when the API key changes.
  Hover shows a markdown tooltip with per-window progress bars.
- **Show MiniMax Usage command**: a new `mightyMax.showUsage` command
  (also reachable via the status bar click) opens a compact webview
  with the same data, a refresh button, and a collapsible raw-response
  disclosure that helps diagnose MiniMax schema drift.
- **`UsageClient` port**: new port in `src/ports/usage-client.ts`
  declaring `fetchUsage(apiKey): Promise<TokenPlanUsage>` plus the
  shared `API_KEY_NAME = 'apiKey'` constant (the manage command
  reads the same SecretStorage key).
- **`UsageUnavailableError`**: typed error with a `kind` discriminant
  (`'unavailable' | 'network' | 'parse'`) and `retriable` flag,
  mirroring `MiniMaxClientError`. The status bar renders every `kind`
  as a neutral icon — never red.
- **Pure-domain normalizer**: `src/lib/domain/usage-normalization.ts`
  is import-free from `vscode` and from any I/O boundary; the
  existing `src/lib/no-vscode.test.ts` static guard already covers
  it. Fixture tests pin the four core invariants: envelope
  validation, "general"-preferred entry selection, status-3
  phantom-bucket skip, remaining→used inversion with [0,100] clamp.
- **`UsageTransportAdapter`**: new adapter in
  `src/adapters/usage-transport.ts`. Maps 5xx → unavailable +
  retriable, 4xx → unavailable + non-retriable, `TypeError` /
  `fetch` throw → network + retriable, non-JSON body → parse,
  schema-drift payload → parse. Tests plant an API-key sentinel
  and assert it never appears in any captured log line, in line
  with the AGENTS.md redaction rule.
- **Manifest additions**: `contributes.icons."mightymax-head"`
  points at the new font; the new `mightyMax.showUsage` command
  carries the same icon for the Command Palette. `assets/fonts/`
  is not on the `.vscodeignore` deny list, so `vsce package` ships
  the font alongside the existing `assets/img/mighty_max_head.png`
  marketplace icon.

### Changed

- **README logo**: the hero `<img>` now points at
  `assets/img/mighty_max_logo_readme.png` (145 kB) instead of
  `mighty_max_logo.png` (8.9 MB). Speeds Marketplace preview
  render and shaves ~8.7 MB off the README payload weight. The
  larger PNG is still in the repo but is now `.vscodeignore`-listed
  so it doesn't ship in the .vsix.

## [0.2.2] — 2026-07-09

T17–T22 + extraction follow-ups. The T17–T22 sweep closed six
production-failure modes captured in `error_from_console.txt` and
the AGENTS.md redaction rule. This release also adds the T20
activation-nudge UI wiring (the `decideUtilityNudge` pure helper from
0.2.2 was already in place; this release surfaces the prompt at
activation time) and extracts the per-event stream loop into
`src/providers/stream-pump.ts` so `src/providers/chat-provider.ts`
shrinks below the 900-line godfile threshold.

### Fixed

- **T17 — Per-model dialect routing**: `dialectForModel(entry)` is a pure domain function; M3 routes through `{baseUrl}/anthropic/v1/messages` (native thinking blocks, `cache_control`, `top_k`), every other model through `{baseUrl}/v1/chat/completions` (OpenAI-style `reasoning_content`). The OpenAI serializer was completed: system prompt injected as a leading `{role:'system',...}` message, `{type:'thinking'}` content parts stripped, `top_k` forwarded when supplied, tool schemas passed through verbatim. `sanitizeAnthropicSchema` lowering moved out of the domain mapper into `serializeAnthropicRequest` so it only fires on the Anthropic path.

- **T18 — Tool-call ID fidelity (MiniMax error 2013)**: orphan tool-result messages now ADOPT rather than DROP. When a `tool_result` arrives without a matching `tool_use` earlier in the outbound message list, the mapper synthesizes a minimal assistant turn (`{role:'assistant', content:'', toolCalls:[{id, type:'function', function:{name:'unknown_tool', arguments:'{}'}}]}`) immediately before the orphan. Tool-call parts found in user-role messages are HOISTED into a synthesized assistant turn at that position instead of being discarded. IDs round-trip byte-identical for the production-shaped id (`call_function_sdx5mhd9w4lr_1`), Unicode (CJK, emoji, greek, punctuation mix, 255-char ids), and underscore-only strings. Empty-text assistant + toolCalls survives both serializers.

- **T19 — Response-part correctness**: the `__minimax_usage__:${json}` chat-text leak is REMOVED; usage now logs as token-count metadata at `debug` only. Thinking parts surface via `progress.report` (using `LanguageModelDataPart` with `application/vnd.minimax.thinking+json` MIME since `LanguageModelThinkingPart` is not in `@types/vscode 1.104` stable typings). Tool-call accumulator flushes on every terminal path — `finishReason === 'tool_calls'`, `finishReason === 'stop' / 'length' / 'content_filter'` after a tool-call delta, stream-end with no finish marker (abandonment), and mid-stream transport errors. Idempotent via the empty-state guard.

- **T21 — Tool filtering defaults**: smart filtering now defaults to **OFF**. `maxTools` raised to 64. `alwaysIncludeTools` switched to the real Copilot tool names with the `copilot_` prefix pin (and `run_in_terminal`, `apply_patch`, `grep_search`, `file_search`, `semantic_search`). The pure-domain `filterTools` (`src/lib/domain/tool-filter.ts`) replaces the inline `ChatProvider.filterTools` method. History-referenced tools (already used in this request's tool*use history) are pinned automatically and cannot be silently dropped by the cap. The matcher's substring rule does NOT also fire for prefix pins (so `my_copilot_helper` is NOT falsely matched by `copilot*`).

- **T22 — Logging hygiene**: `summarizeRequestForLog(request, dialect)` returns only structural keys (dialect, model, message counts by role, tool count, referenced tool-call ids, has-system / has-thinking / cache-marker presence, approximate content char-count). Never message content, never tool schemas. `summarizeErrorBody(bodyText)` parses the MiniMax error envelope as JSON and surfaces `{errorType, errorMessage, errorCode}`; falls back to `{bodyParseFailed: true}` for HTML / non-JSON bodies. All four `JSON.stringify(requestBody)` and raw `errorBody` log sites in the 400/5xx branches were rewritten to use these helpers. The sentinel-based redaction guard test plants `SENTINEL_USER_CONTENT_9f3a` in the user message + system prompt and asserts no captured log line contains message-boundary keys (`"messages":`, `"system":`).

### Added

- **T20 — Utility-model onboarding**: new command `mightyMax.configureUtilityModels` (and a "Configure utility models" row on the `mightyMax.manage` QuickPick) writes one of three settings with a single click. **Activation nudge** (this release) fires at most once per VS Code install: when the API key is stored AND `chat.byokUtilityModelDefault` is `'none'`/unset AND `chat.utilityModel` is unset AND the user has not previously dismissed the prompt, an information message surfaces with *Configure* / *Don't ask again* buttons. The dismissal flag persists in `globalState` (key `minimax.utilityNudgeDismissed.v1`); the prompt never reappears after either outcome.
- **Stream-pump extraction**: the per-event `for await` consumer inside `ChatProvider.provideLanguageModelChatResponse` moved to `src/providers/stream-pump.ts` (`pumpProviderStream`). The function consumes a `MiniMaxStreamEvent` iterable, projects it onto `vscode.Progress<vscode.LanguageModelResponsePart>`, accumulates text / thinking / tool-calls, and flushes the tool-call accumulator on every terminal path (mid-stream error, any `finishReason`, stream-end with no finish marker). New tests in `src/providers/stream-pump.test.ts` lock the four T19 invariants (finish/tool_calls, finish/stop after tool-call, stream-end with no marker, mid-stream error). `chat-provider.ts` shrinks to ~720 lines, below the 900-line godfile threshold the T19 spec called out.

  Closes the `No utility model is configured for 'copilot-utility-small'` error users hit the moment they select a MiniMax model as the main agent model. The pure `decideUtilityNudge` helper (the 4-condition conjunction, 8-case truth table fully tested) drives the new activation nudge.

## [0.2.1] — 2026-07-07

### Fixed

- **M3 Anthropic tool-call round-trip**: `mapRequestToMiniMax` now validates orphan `tool_result` blocks unconditionally, closing the `invalid params, tool result's tool id not found (2013)` failure captured in `error_from_console.txt`. A `tool_use_id` without a matching `tool_use` in the conversation is always dropped (with a warning) regardless of how many assistant tool-calls the request carries elsewhere.
- **M3 catalog token budgets**: the static `BUILT_IN_CATALOG` now advertises `maxInputTokens: 1_000_000` and `maxOutputTokens: 128_000` for M3 (was `1_040_384` / `8_192`). The previous values were a guess and were hiding the model's real headroom from VS Code's context-window widget. Mirrors the canonical `models.dev` entry for the `minimax` provider. The actual request still ships with `max_tokens: 32_000` (opencode `OUTPUT_TOKEN_MAX`); the catalog value drives the picker UI and utility-model budget math, not the request body.
- **M3 thinking parity with opencode**: `getThinkingConfig` now sends `thinking: { type: 'adaptive' }` for M3 on the Anthropic dialect (was `enabled` with an explicit `budget_tokens` of half the request's `max_tokens`). `adaptive` lets M3 decide its own per-request budget; locking it at a fixed fraction was burning output tokens on planning the model would not have spent on its own.

## [0.2.0] — 2026-06-17

### Added

- **Anthropic prompt caching**: `MiniMaxClientAdapter` now stamps `cache_control: { type: 'ephemeral' }` on the system block and the last two user-history messages of every Anthropic request. MiniMax charges cached reads at roughly 10% of fresh tokens; in a VS Code agent loop the system prompt and recent turns are sent every iteration, so this is a 5–10× cost reduction on long agent runs. The mapper computes the last-2 indices from the reconciled message list and the transport attaches the marker to the last text or `tool_use` block in each targeted message (Anthropic ignores `cache_control` on images).
- **M3 thinking opted in on the Anthropic dialect**: `ChatProvider` now sends `thinking: { type: 'adaptive' }` on every M3 request. MiniMax's Anthropic-compatible interface defaults thinking **off** (unlike Chat Completions, which default it on), so without this opt-in M3 was rushing the first tool call with no planning. `adaptive` lets M3 decide its own per-request budget (the opencode reference: `transform.ts:680-688`, `1147-1150`); locking the budget at a fraction of `max_tokens` with `enabled` was burning output tokens on planning the model would not have spent on its own. M2.x and M1 keep their existing behavior; the opt-in is M3-specific by id.
- **Per-model sampling parameters**: `ChatProvider` now pins `temperature = 1.0`, `top_p = 0.95`, and `top_k ∈ {20, 40}` per the opencode reference implementation. M2.5 / M2.7 get `top_k = 40`; bare M2, M3, and the unknown-model fallback get `top_k = 20`. Sending the upstream default (or omitting the params) was producing noticeably different outputs; this is one of the highest-leverage correctness wins for M-series fidelity.
- **Configurable system prompt**: new `mightyMax.systemPrompt` setting accepts a string override of the M3 preamble. When the setting is empty or whitespace-only, Mighty Max sends a short default that nudges M3 to plan before the first tool call. The system block is always cached (`cache_control: ephemeral`) so the prefix is reused across requests at the lower cache-read rate.
- **`max_tokens` clamp to 32_000**: agent turns now ship with `max_tokens: 32_000` (opencode `OUTPUT_TOKEN_MAX`) instead of falling through to MiniMax's default 4_096 or unbounded output. Prevents a runaway completion from burning the whole context window on a single turn.
- **Surrogate code-point sanitization**: every text payload (system prompt, user text, assistant text, tool-result content, thinking blocks) is now run through `sanitizeSurrogates` before serialization. Anthropic returns `400` for strings with unpaired UTF-16 surrogates; VS Code tool results (file contents, terminal output, error pages) routinely contain them. Lone high surrogates (`U+D800–U+DBFF` not followed by a low surrogate) and lone low surrogates (`U+DC00–U+DFFF` not preceded by a high surrogate) are replaced with `U+FFFD` (replacement character).
- **Anthropic-compatible JSON Schema lowering for tool inputs**: `mapToolsToMiniMax` runs every `inputSchema` through `sanitizeAnthropicSchema` before serialization. The sanitizer drops `const` (collapses to `enum: [const]`), drops `$ref` siblings (Anthropic expands refs and rejects unknown sibling keywords), collapses tuple `items: [a, b]` to `items: a` (Anthropic requires a single schema), drops `additionalProperties: false` (Anthropic rejects the strict form), and preserves every standard JSON Schema validation keyword (`minimum`, `maximum`, `pattern`, `format`, `minLength`, `maxLength`, `minItems`, `maxItems`, `default`, `examples`, etc.) verbatim. MCP servers and third-party extensions routinely ship schemas that use Anthropic-incompatible keywords; the lowerer closes the gap so the wire request is always accepted.
- **Empty-content strip on the Anthropic dialect**: `mapRequestToMiniMax` now strips empty text parts (and any message whose surviving parts are empty after stripping) before the request hits the wire. Anthropic rejects messages with empty `text` / `reasoning_content` content with HTTP 400; messages whose only valid payload was tool calls (and now have empty text after stripping) are preserved with `content: ''` so the `tool_use` blocks survive.
- **LRU-bounded thinking cache**: the `thinkingCache` field on `ChatProvider` is now an `LruMap(128)` instead of an unbounded `Map`. Long-running sessions cannot grow the cache without limit, and a touch-on-read promotes hot thinking blocks to the most-recently-used position. The cache key is `sha256(modelId + toolCallIds)` — stable across tool-call re-orderings and model switches, and resistant to the previous `[object Object]`-class collision in the join-based key.
- **Bounded token counting**: `provideTokenCount` now uses 3.7 chars/token for the M3 / Anthropic family and 3.5 chars/token for the M2.x / OpenAI family. The previous 4.0 / 3.5 split over-estimated M3 by ~10–15% and made the context-window widget drift relative to the model's actual usage. The two values stay distinct so the family-aware heuristic still produces different counts per family.
- **Project-local `vscode` test stub**: new `.tmp-test/vscode-stub.cjs` provides the minimal `vscode` API surface (`EventEmitter`, `CancellationTokenSource`, `LanguageModel*Part`, `workspace.getConfiguration`, `ConfigurationTarget`) so the chat-provider test suite can exercise the provider against an in-process stub instead of requiring a full VS Code host. The pre-existing `~/.vscode-insiders/tmp/tmp_vscode_13/vscode-stub.cjs` (no workspace support) is now superseded.

### Changed

- **`MiniMaxCompletionRequest` extended**: the port's request shape now carries `topP`, `topK`, `thinking` (`{ type, budgetTokens? }`), `systemPrompt`, and `cacheMarkers`. The chat-provider builds the request from per-model helpers (`getModelSampler`, `getThinkingConfig`, `getMaxTokensForModel`) so the opencode defaults are the single source of truth.
- **`mapRequestToMiniMax` returns `cacheMarkers`**: the function's return type now includes a 1-indexed list of message positions to receive `cache_control`. The transport stamps the marker on the wire; the mapper is dialect-agnostic.
- **`serializeAnthropicRequest` is the cache-stamping point**: the system block always carries `cache_control: ephemeral` when present; the last two `cacheMarkers` (computed by the mapper) receive the marker on their last `text` or `tool_use` block. Image blocks are skipped (Anthropic ignores `cache_control` on images).
- **`provideTokenCount` family heuristic tightened**: 4.0 → 3.7 chars/token for the Anthropic family; 3.5 → 3.5 for the OpenAI family. The M3 vs M2.5 counts remain distinct so existing tests asserting family-aware divergence pass.
- **`filterTools` and `readSystemPromptOverride` made defensive**: when `vscode.workspace` is unavailable (e.g. host-free test harness), `filterTools` returns the input tool list unchanged and `readSystemPromptOverride` returns the default preamble. Production VS Code has workspace; the test stub does not.

### Fixed

- **Anthropic requests now set `thinking` for M3**: previously the request body omitted the `thinking` block entirely, so M3 on the Anthropic interface answered with no extended thinking. The Anthropic interface defaults thinking off; the fix is the new `thinking: { type: 'adaptive' }` body param wired in `serializeAnthropicRequest`.
- **Anthropic request bodies no longer leak unpaired surrogates**: tool results containing binary output, terminal escape codes, or malformed UTF-16 from third-party tools were producing sporadic `400` errors that looked transient. `sanitizeSurrogates` is now applied to every text payload before the wire.
- **MCP / extension tool schemas with `const`, `$ref` siblings, tuple `items`, or `additionalProperties: false` no longer 400**: Anthropic's tool validator rejects each of these shapes. `sanitizeAnthropicSchema` is now mandatory in the outbound `mapToolsToMiniMax` path; the lowerer preserves every standard JSON Schema keyword Anthropic does accept so constraints like `minimum` / `maximum` / `pattern` / `format` survive intact (regression-tested against the existing round-trip test).
- **Anthropic prompt-cache reuse**: every system block (when present) now carries `cache_control: ephemeral`, so the system preamble is reused across requests at the discounted rate on a long agent loop. The last two user-history messages also receive the marker.
- **Empty assistant messages with tool calls were dropped**: `applyAnthropicRequestTransform` originally stripped assistant messages whose `content` was `''` (e.g. a prior assistant turn that emitted only tool calls). The transform now preserves the message when it carries `toolCalls`, so Anthropic `tool_use` blocks survive even when the surrounding text content is empty.
- **Tool-filter regression in the host-free test harness**: `filterTools` was calling `vscode.workspace.getConfiguration` unconditionally, which threw on the test stub. The chat-provider now treats a missing `vscode.workspace` as "use defaults" and returns the input tool list unchanged, so the test suite can exercise the provider without a host.

### Internal

- New `src/lib/domain/anthropic-transform.ts`: hosts `sanitizeSurrogates`, `sanitizeAnthropicSchema`, `applyAnthropicRequestTransform`, `getModelSampler`, `getMaxTokensForModel`, `getThinkingConfig`. Pure, framework-free; no `vscode` imports.
- New `src/lib/domain/lru.ts`: a minimal bounded `LruMap<K, V>` with `set`, `get`, `has`, `touch`, `delete`, `clear`.
- 52 new unit tests in `src/lib/anthropic-transform.test.ts` covering surrogate sanitization (6), schema lowering (17), `applyAnthropicRequestTransform` (10), per-model sampler (4), max-tokens clamp (1), M3 thinking config (4), `LruMap` (10).
- Chat-provider tests now assert the per-model sampling params, max_tokens clamp, M3-native `thinking` block, default system prompt, and cache markers on the outgoing request.

## [0.1.4] — 2026-06-14

### Added

- **Smart tool filtering**: When M3 receives 80+ tools (common in MCP-heavy VS Code setups) it stops calling tools and generates text instead. Smart filtering automatically scores and reduces the tool set sent per request based on keyword relevance, historical call frequency, or a hybrid of both. New settings: `mightyMax.enableSmartToolFiltering` (default `true`), `mightyMax.maxTools` (default `30`), `mightyMax.alwaysIncludeTools` (priority list), `mightyMax.toolFilterStrategy` (`"relevance"` | `"usage"` | `"hybrid"`). See `SMART_TOOL_FILTERING.md` for details.
- **Thinking block passback cache**: A per-provider shadow cache stores thinking blocks with their Anthropic signatures keyed by a hash of the preceding assistant message. Cached blocks are re-injected into enriched messages before each request so M3 extended-thinking round-trips survive VS Code's history reconstruction, bridging the gap until `LanguageModelThinkingPart` is available in `@types/vscode`.
- **Capability validation guards**: `evaluateAgentEligibility` now rejects model capability objects that carry non-boolean flags (e.g. a string `"true"`) and returns typed reasons explaining the failure instead of silently producing incorrect eligibility.
- **`tool-call` / `tool-result` callId validation**: `validateMessages` now emits a `missing-tool-call-id` error for any tool-call or tool-result part that lacks a non-empty `callId`, surfacing wire mistakes before they reach the transport.
- **Robust `callId` extraction**: new `partCallId` helper resolves the call id from `part.callId`, `part.toolCall.callId`, or `part.toolResult.callId` to cover all shaped variants that flow through the mapper.
- **Tool usage statistics**: `ChatProvider` accumulates per-tool call counts across the provider lifetime; the smart filter uses these counts to prioritise tools that have been successfully called before.

### Changed

- **`mapRequestToMiniMax` uses enriched messages**: thinking-block injection happens before the mapper sees messages, so the Anthropic `thinking` blocks land in the correct assistant turn on the wire.
- **`StartStreamingRequest` extended**: `MiniMaxClient` port now carries optional `thinking` configuration (`type`, `budgetTokens`) surfaced from `ThinkingStyle` so the transport can forward the right extended-thinking parameters to MiniMax.
- **Streaming log level raised to `info`**: the "Starting streaming request" log line is now `info` (was `debug`) and includes `toolMode` and the full tool name list for easier on-call diagnosis.
- **`MappingValidationError` code union extended**: the discriminated `code` type now includes `'missing-tool-call-id'` so callers get exhaustive narrowing.

### Fixed

- **Transient 5xx server errors now retried**: `MiniMaxClientAdapter` now retries 500, 502, 503, 504, and 529 (overloaded) responses with the same bounded exponential backoff strategy used for 429 and network errors (up to `maxRetries` attempts). Previously all 5xx errors failed immediately on first occurrence. The transport also logs detailed request/response diagnostics for all 5xx errors similar to 400 errors, making server-side failures easier to diagnose.
- **`pendingToolUseStarts` made request-scoped**: moved the Anthropic tool-use header buffer from module-level to per-request `MutableParseState` so an abandoned stream cannot leak tool-call fragments into a concurrent request on the same transport instance.

## [0.1.2] — 2026-06-10

### Fixed

- **Transport double-read of error body**: `MiniMaxClientAdapter` no longer crashes with `Body is unusable: Body has already been read` on 4xx/5xx responses. The error body is now read once and re-wrapped into a new `Response` so logging and error propagation both have access to it (was previously the case in `error_from_console.txt`).
- **Anthropic `tool_use` blocks lost across turns**: `mapRequestToMiniMax` now preserves `tool-call` parts in assistant history (instead of warning and dropping them), so Anthropic `tool_use`/`tool_result` round-trips survive across multi-round agent loops.
- **Orphan `tool_result` in request payload**: `mapRequestToMiniMax` now drops `role: 'tool'` wire messages whose `toolCallId` doesn't match any `tool_call` id from the immediate prior assistant turn, and surfaces a typed warning. Anthropic rejects the request outright with `400 invalid params, tool result's tool id not found (2013)` if a `tool_result` references a `tool_use_id` the assistant never emitted. The chat-provider's history scrubber can drop the `tool_use` half while keeping the `tool_result`; the reconciler closes the gap so the user no longer sees a hard 400 mid-session.
- **Structured tool result rendered as `[object Object]`**: the message mapper now `JSON.stringify`s non-string content before it hits the wire. Anthropic's `tool_result.content` rejects objects and falls back to `String(obj) → [object Object]`; enforcing a primitive string at the mapper boundary is the only safe place to do this.
- **`tool-call` part emitted on a non-assistant role**: now dropped with a typed `unsupported-content` warning. The matching `tool-result` on the next message is then dropped by the reconciler, so the pair never breaks the assistant/tool alternation the Anthropic protocol requires.
- **Slow request stalls surfaced silently**: `MiniMaxClientAdapter` now emits a `warn`-level `MiniMax request slow — possible model stall` line (visible at the default log level) when `elapsedMs > 20_000`, and includes `cacheReadTokens` / `cacheCreateTokens` from the stream's `usage` block so a stall is diagnosable as "cold cache, real work" vs "warm cache, server-stalled." The completion `info` log carries the same cache fields so non-slow requests are also observable.
- **Abandoned stream silently completing an empty turn**: when a stream ends without a terminal `finishReason` marker and `elapsedMs > 30_000`, the transport now throws a typed `MiniMaxClientError({ kind: 'abandoned' })`. The chat-provider catches it and surfaces a user-visible message ("The model started a response but its tool loop was interrupted before any tool calls could run. Try again — if the issue persists, the model may be hitting a context-window or rate-limit ceiling.") instead of letting the turn end with "I'll build X now" and no follow-up execution. The 30+ second requests observed in long Mighty Max sessions (Sturgis WXR exporter, etc.) are now caught and reported instead of being silently absorbed. See `tasks/T16-server-side-cache-observability.md` for the diagnostic recipe.
- **Empty stream treated as success**: a stream that delivers zero events now throws `MiniMaxClientError({ kind: 'network' })` instead of being logged as a successful completion with no output. The transport still throws `kind: 'abandoned'` for the more common case of "events arrived but no finish marker."
- **MiniMax Anthropic endpoint authentication**: switched from `x-api-key` to `Authorization: Bearer` to match MiniMax's actual Anthropic-compatible endpoint requirements.
- **Anthropic message ordering**: leading assistant text is now folded into the system prompt so the Anthropic `messages` array always begins with a user turn (Anthropic API requirement), while tool calls are preserved.
- **Anthropic tool schema conversion**: OpenAI-format tools and `tool_choice` are now translated to Anthropic's `input_schema` and `{type,name}` shape.
- **Temperature clamping**: outgoing `temperature` is now clamped to `[0, 2]` for both MiniMax dialects.

## [0.1.0] — 2026-06-10

### Added

- **Full MiniMax M-series model support**: M3, M2.7, M2.5, M2, M1 appear in VS Code Chat model picker under `minimax` vendor
- **Complete BYOK chat provider**: Ask, Edit, Inline Chat, Agent mode, custom agents, and utility tasks all supported
- **Agentic tool calling**: Multi-round agent loops with built-in tools (apply-edit, run-in-terminal), extension tools, and MCP server tools
- **Image input support**: M3, M2.7, M2.5, M2 accept images via data URIs
- **Thinking blocks**: M3 surfaces native Anthropic-style thinking; M2.x surfaces OpenAI-style reasoning
- **Token usage tracking**: Accurate context-window widget updates via prompt/completion token counts
- **Anthropic-compatible endpoint**: All models use MiniMax's Anthropic-compatible protocol (`/v1/messages`)
- **API key management**: Secure SecretStorage-based key lifecycle via `Mighty Max: Manage` command
- **Utility model eligibility**: Any MiniMax model can serve as `chat.utilityModel` for commit messages and doc generation
- **Comprehensive test coverage**: 207+ unit and integration tests covering agent loops, tool parity, message mapping, and error handling
- **Extension icon**: Mighty Max head logo (377×377 PNG with transparency)
- **Enhanced marketplace metadata**: Categories (AI, Chat, Machine Learning), keywords (minimax, m3, byok, copilot, agent, mcp)

### Changed

- **Anthropic protocol default**: Switched all models to Anthropic-compatible endpoint (VSCode prefers Anthropic over OpenAI)
- **Capability matrix documentation**: README now explicitly lists supported features and GitHub Copilot-exclusive features outside BYOK boundary

### Security

- API keys stored exclusively in `context.secrets` (SecretStorage), never in settings
- Logger redacts API keys, Authorization headers, and 401 response bodies at all log levels
- Base URL setting restricted in untrusted workspaces
- Transport errors surface as user-visible chat errors without crashing extension host
- Bounded JSON repair for malformed tool calls prevents agent turn abortion

### Fixed

- Tool-call argument JSON repair for truncated/malformed streamed payloads
- Parallel tool calls with correct result matching across multi-round loops
- Type narrowing with type guards instead of unsafe type assertions

---

## [0.0.1] — 2026-06-09

### Added

- VS Code extension scaffold with strict TypeScript and esbuild bundling
- `languageModelChatProviders` contribution under the `minimax` vendor
- `Mighty Max: Manage` command for API key lifecycle
- Settings: `mightyMax.baseUrl`, `mightyMax.logLevel`
- Capability manifest: untrusted/virtual workspaces (limited)
- ESLint flat config with deny profile (no-floating-promises, no-explicit-any, etc.)
- `@vscode/test-cli` profiles: unit and integration
- GitHub Actions CI: Ubuntu/Windows/macOS matrix
