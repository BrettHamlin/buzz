# MCP Apps — Workboard Initiative Plan

Companion to [MCP_APPS.md](MCP_APPS.md) (the design spec — source of truth
for all technical detail). This file is the issue breakdown for the
initiative, sized so every issue is **small (S) or medium (M)**, with
dependencies chosen to maximize parallel lanes.

**Initiative:** *MCP Apps support in Buzz — interactive agent widgets in
channels (relay + CLI + desktop + harness), shipped as an experimental
feature.*

**Working agreement — local-first:** all building and testing happens
locally (`just ci`, `just test`, local Playwright runs, local relay +
Postgres/Redis via Docker). Commits stay on the local branch. **Nothing is
pushed to any remote — no branches, no PR comments, no
`post-screenshots.sh` runs (it pushes to a GitHub branch) — until the
entire initiative works end-to-end (E3 green) and the push is explicitly
approved.** Screenshot evidence is saved under `test-results/` and attached
at push time.

**Initiative description:** Implement docs/MCP_APPS.md end-to-end: agents
post interactive MCP Apps widgets into channels (`buzz app post`), the
desktop renders them in sandboxed iframes behind the `mcpApps` experimental
flag (Settings → Experiments), widget interactions round-trip as agent turns
(43100 → turn prompt → `buzz app result` → 43101), widgets live-update via
replaceable state events (30178), and the harness base prompt teaches stock
MCP Apps servers to work with no per-agent code. Fork-hygiene constraint
throughout: upstream files touched only at the single-line insertion points
in spec §10; all logic in new files; buildable as an upstream PR, viable as
a fork feature if declined.

---

## Dependency graph

```mermaid
graph TD
  I0[I0 Land spec + flag entry]
  I0 --> R1[R1 Kind registry]
  I0 --> R3[R3 Sandbox proxy route]
  I0 --> R4[R4 Dedicated widget upload]
  I0 --> D1[D1 Kind mirrors + event parsing]
  I0 --> D2[D2 Blob fetch + verify]
  R1 --> R2[R2 Ingest scopes + relay tests]
  R1 --> C1[C1 buzz app post]
  R1 --> H1[H1 Harness action routing]
  C1 --> C2[C2 buzz app update/result]
  D1 --> D3[D3 McpAppFrame read-only]
  D2 --> D3
  R3 -.soft.-> D3
  D1 --> D6[D6 relayBridge]
  D3 --> D4[D4 MessageRow + FeatureGate]
  D4 --> D5[D5 E2E: render/flag/signer]
  D3 --> D7[D7 Interactions + pending UX]
  D6 --> D7
  C2 --> E1[E1 Headless full-loop test]
  R2 --> E1
  C2 --> H2[H2 Base-prompt capture]
  H1 --> H2
  C1 --> H2
  D7 --> E2[E2 Live updates]
  C2 --> E2
  H2 --> E3[E3 Stock-server acceptance]
  D7 --> E3
  E2 --> E3
  D5 --> E4[E4 Hygiene audit + PR prep]
  E1 --> E4
  E3 --> E4
```

**Parallel lanes after I0:** `R1`, `R3`, `D1`, `D2` all start immediately.
After R1: `R2`, `C1`, `H1` in parallel. Desktop lane (D3→D4→D5 and D6→D7)
proceeds independently of the Rust lanes. Widest point: 5 issues in flight.

**Critical path:** I0 → R1 → C1 → C2 → H2 → E3 → E4 (7 issues), with
I0 → D1 → D3 → D7 → E2 → E3 the co-critical desktop chain.

---

## Issues

### I0 — Land design spec + experimental flag entry
**Size:** S · **Depends:** — · **Phase:** 0

Commit `docs/MCP_APPS.md`, `docs/MCP_APPS_PLAN.md`, and the `mcpApps` entry
in `preview-features.json` (all already authored on the working branch) to
the fork's integration branch.

**Acceptance criteria**
- Spec + plan merged; `preview-features.json` parses (6 features).
- Settings → Experiments shows an "MCP Apps" toggle, off by default,
  toggling persists (existing `useFeatureToggle` machinery — no new code).
- `just ci` green.

---

### R1 — Register the four event kinds in buzz-core
**Size:** S · **Depends:** I0 · **Phase:** 0

Add to `crates/buzz-core/src/kind.rs` exactly per spec §3:
`KIND_STREAM_MESSAGE_MCP_APP = 40009`, `KIND_MCP_APP_STATE = 30178`,
`KIND_MCP_APP_ACTION = 43100`, `KIND_MCP_APP_ACTION_RESULT = 43101`.
Doc comments in file style; `ALL_KINDS` entries; compile-time
param-replaceable assert for 30178 (mirror `KIND_TEAM`).

**Acceptance criteria**
- Constants + docs + `ALL_KINDS`; no collisions (existing collision test).
- `const` assert: 30178 ∈ 30000–39999.
- Unit test: each new kind round-trips through the kind registry helpers.
- Diff touches only `kind.rs` (fork-hygiene: insertion-point-only).
- `just ci` green.

---

### R2 — Ingest scopes + relay integration tests
**Size:** M · **Depends:** R1 · **Phase:** 0

Four match arms in `required_scope_for_kind()`
(`crates/buzz-relay/src/handlers/ingest.rs`) → `Scope::MessagesWrite`.
Integration tests in `crates/buzz-test-client/tests/` (new
`e2e_mcp_apps.rs`).

**Acceptance criteria**
- Integration tests (run under `just test`, Postgres + Redis):
  - submit well-formed 40009 (h-tag, instance, blob, app tags) → accepted,
    queryable by kind + h-tag;
  - 30178 replace: two events same (pubkey, d) → only latest returned;
  - 43100/43101 accepted and queryable by e-tag;
  - unauthenticated / wrong-scope submission rejected.
- Ingest diff is 4 single-line match arms only.
- `just ci` + `just test` green.

---

### R3 — Sandbox proxy route on the relay
**Size:** M · **Depends:** I0 (parallel with R1/R2) · **Phase:** 0

Static `sandbox_proxy.html` served at `GET /app-sandbox/` per spec §4.3:
page reads `?csp=<json>` and the relay handler echoes a real
`Content-Security-Policy` response header built from it; page implements
the ext-apps double-iframe proxy contract. New handler module in
`crates/buzz-relay/src/api/`; one route line in `router.rs`.

**Acceptance criteria**
- HTTP tests: 200 + `text/html`; CSP header present and mirrors the
  `csp` param; malformed `csp` → safe default-deny header (never 500).
- Header-based CSP (not meta-tag-only) — the tamper-proof path.
- Served on the relay origin; no relay auth required (static page).
- Router diff is one route registration; logic lives in the new module.
- `just ci` green.

---

### R4 — Dedicated MCP App widget upload
**Size:** S · **Depends:** I0 · **Phase:** 0

Add authenticated `PUT /app-upload` as the only HTML upload door for MCP App
widgets. Reuse the host-derived tenant binding, NIP-43 membership gate,
BUD-02 hash validation, upload rate/concurrency controls, moderation record,
and content-addressed sidecar pipeline. Do not pass it through generic upload
sniffing/dispatch.

**Acceptance criteria**
- Request contract is exactly normalized `Content-Type: text/html`; body is
  valid UTF-8 and capped at 1 MiB during its first read (never the generic
  roughly 100 MiB file limit).
- The widget path stores exact MIME `application/vnd.buzz.mcp-app` and an
  attachment-only extension/sidecar; media GET responds with attachment,
  `nosniff`, and `CSP: default-src 'none'`.
- Generic `/upload` and `/media/upload` still return 415 for HTML.
- Integration transcript covers authenticated upload, stored MIME, byte
  round-trip, non-executable response headers, and generic-route regression.
- `cargo test -p buzz-media`, `just test`, and `just ci` green.

---

### C1 — `buzz app post` subcommand
**Size:** M · **Depends:** R1 · **Phase:** 1

New `app` subcommand group in `crates/buzz-cli` (new module `app.rs`;
wire REST/WS in `client.rs` per repo convention). `post` uploads HTML via
the dedicated `/app-upload` door, mints instance uuid, publishes 40009 with spec §3.1 tag layout
(`--html <file|->`, `--input`, `--result`, `--fallback`, `--channel`,
`--thread`, `--tool`).

**Acceptance criteria**
- Write returns `{event_id, accepted, message}` + `instance` (create adds
  entity id, repo convention); exit codes 0/1/2/3/4 per CLI contract.
- Oversized `--result` (> event budget) automatically offloaded to Blossom
  with a `blob` role=result tag (spec §3.1).
- Unit tests: event construction (tags, content fallback), arg validation,
  stdin `-` path.
- Live-verified against R2 relay (documented in `crates/buzz-cli/TESTING.md`).
- `just ci` green.

---

### C2 — `buzz app update` + `buzz app result`
**Size:** S · **Depends:** C1 · **Phase:** 2–3

`update --instance <uuid> --result <json>` publishes 30178 (d = instance).
`result --action <event-id> --result <json>` publishes 43101 (e → action,
p → requester, h from the action event).

**Acceptance criteria**
- Both commands follow C1's module/output/exit-code patterns.
- `update` twice → relay returns only latest (verified against R2 tests).
- `result` copies h/p addressing from the referenced 43100 (fetches it;
  errors cleanly if missing — exit 1).
- Unit tests for event construction; TESTING.md runbook updated.
- `just ci` green.

---

### D1 — Desktop kind mirrors + event parsing library
**Size:** M · **Depends:** I0 (parallel with Rust lanes) · **Phase:** 1

Mirror the four kinds in `desktop/src/shared/constants/kinds.ts`. New
`desktop/src/features/mcp-apps/lib/appEvents.ts`: zod schemas + parsers for
40009 anchors (tags → typed `{instance, tool, blob{url,sha256,mime}, app
payload, fallback}`), 30178 state, 43101 results. Malformed events parse to
a typed error, never throw.

**Acceptance criteria**
- `.test.mjs` unit tests (repo pattern): well-formed anchor; missing
  instance/blob/app tags; oversized payload; junk JSON in `app` tag; state
  + result parsing; latest-wins comparator for 30178 (created_at, id
  tiebreak).
- No imports from other feature folders (feature isolation rule).
- Kind values match `kind.rs` (cross-checked literal test).
- `just ci` green.

---

### D2 — Blob fetch + integrity verification
**Size:** S · **Depends:** I0 · **Phase:** 1

`desktop/src/features/mcp-apps/lib/blobFetch.ts`: fetch widget HTML through
the existing media-proxy path (follow `resetMediaCaches` conventions for
community-scoped caching), verify sha256 against the anchor tag, enforce
1 MiB cap, in-memory content-addressed cache.

**Acceptance criteria**
- Unit tests with mocked fetch: hash match; hash mismatch → typed
  rejection (never renders); >1 MiB → rejection; cache hit skips refetch.
- Cache registered in `resetCommunityState()`
  (`useCommunityInit.ts`) — community-switch leak rule from AGENTS.md.
- `just ci` green.

---

### D3 — McpAppFrame: sandboxed read-only rendering
**Size:** M · **Depends:** D1, D2 (R3 soft — stub sandbox URL in tests) · **Phase:** 1

`desktop/src/features/mcp-apps/ui/McpAppFrame.tsx` — the ONLY file that
imports `@mcp-ui/client` (swappable seam), lazy-loaded via `React.lazy`
(the `DiffMessage` pattern). `AppRenderer` in documented no-client mode:
`html` from D2, `toolInput`/`toolResult` from D1 payload, `sandbox.url` →
`<relay-origin>/app-sandbox/`, `sandbox.csp` default-deny (relay origin
only), `hostContext` from Buzz theme. No action handlers yet — interactions
no-op gracefully.

**Acceptance criteria**
- Add `@mcp-ui/client` to `desktop/package.json` (the one allowed dep);
  bundle impact contained by lazy loading (verify chunk split in build).
- Renders a fixture widget; theme (light/dark) passed via hostContext.
- `onOpenLink` stub: no-op + logged (confirm dialog arrives in D7).
- Unit test: component mounts with fixture resource; error boundary shows
  fallback text on renderer failure (widget bugs never break the timeline).
- Text sizing uses rem tokens only (`pnpm check:px-text` passes).
- `just ci` green.

---

### D4 — Timeline integration + FeatureGate
**Size:** S · **Depends:** D3 · **Phase:** 1

One `case KIND_STREAM_MESSAGE_MCP_APP` arm in `renderBody()`
(`MessageRow.tsx`) delegating to `ui/McpAppMessage.tsx`, which enforces:
feature flag ON (`useFeatureEnabled("mcpApps")`), signer is a known agent
pubkey (`isKnownAgentPubkey`, the config-nudge precedent). Anything else →
render `content` as plain markdown (built-in graceful degrade).

**Acceptance criteria**
- MessageRow diff is a single case arm (fork-hygiene insertion point).
- Flag OFF → fallback text renders; flag ON + non-agent signer → fallback;
  flag ON + agent signer → widget. All three covered by unit tests on
  `McpAppMessage` predicate logic.
- Screenshot via existing tooling:
  `just desktop-screenshot --messages` injecting a kind-40009 mock message
  (mock bridge supports `kind` + `extraTags`) — saved locally under
  `test-results/` (posting deferred to push time per the working
  agreement).
- `just ci` green.

---

### D5 — Playwright E2E: rendering, flag, signer gate
**Size:** M · **Depends:** D4 · **Phase:** 1

New spec in `desktop/tests/e2e/` registered in `playwright.config.ts`
(smoke project), using the repo's mock-bridge patterns: `installMockBridge`,
`addInitScript` BEFORE bridge (to seed the flag in localStorage),
`waitForMockLiveSubscription` before `__BUZZ_E2E_EMIT_MOCK_MESSAGE__`,
`waitForAnimations` before every screenshot, `clip` scoping,
sha256-distinctness across captured states.

**Acceptance criteria**
- Scenarios: (1) flag ON + agent-signed 40009 → iframe renders fixture
  widget; (2) flag OFF → fallback text, no iframe; (3) non-agent signer →
  fallback. Each asserted via locators, not pixels.
- Screenshots per state; all hashes distinct (`shasum -a 256` gate).
- Kill-port-4173 + rebuild noted in spec header (stale-server gotcha).
- Spec passes in CI-equivalent local run (`pnpm exec playwright test`).

---

### D6 — relayBridge: action publish + result await
**Size:** M · **Depends:** D1 (parallel with D3–D5) · **Phase:** 2

`desktop/src/features/mcp-apps/lib/relayBridge.ts`: publish 43100 (h, e →
anchor, p → agent, instance), subscribe for the matching 43101 (e-tag →
action id, signer must equal anchor signer), resolve/reject with
configurable timeout (default 120s — actions ride agent turns). Pending
registry keyed by action event id; module-level state gets a reset wired
into `resetCommunityState()`.

**Acceptance criteria**
- Unit tests with a fake relay client: happy path; timeout → typed
  timeout error; wrong-signer 43101 ignored; duplicate 43101 idempotent;
  community-switch reset clears pending.
- No UI in this issue — pure lib, no imports from other features.
- `just ci` green.

---

### D7 — Wire interactions + pending/timeout UX
**Size:** M · **Depends:** D3, D6 · **Phase:** 2

Connect `AppRenderer` handler props to D6: `onCallTool` → bridge round-trip;
`onReadResource` → D2 blob resolve, else bridge; `onOpenLink` → Tauri
shell-open behind a user confirmation dialog. `ui/McpAppPending.tsx`
overlay: pending spinner after publish, resolved on 43101, timeout state
with retry affordance.

**Acceptance criteria**
- E2E (extends D5 spec): click fixture-widget button → pending overlay →
  mock 43101 emitted → widget receives result; timeout path shows retry.
- Link-open always shows the confirmation dialog (E2E asserted).
- `onReadResource` for the anchor's own blob never hits the network twice
  (cache assertion).
- `just ci` green.

---

### H1 — Harness: route 43100 into agent turns
**Size:** M · **Depends:** R1 (parallel with C/D lanes) · **Phase:** 2

In `crates/buzz-acp`: subscribe/accept kind-43100 events p-tagged to the
managed agent (`filter.rs` + queue glue, following the existing
message→turn routing), convert to the structured turn prompt from spec §7
("MCP App action on instance …: call `<tool>` with `<args>`, then
`buzz app result --action <id> …`"). Dedup on action event id; respect
existing turn-queue ordering and shutdown semantics.

**Acceptance criteria**
- Unit tests in the harness's existing test style: 43100 → one queued
  turn with correctly formatted prompt; duplicate delivery → one turn;
  43100 for another agent's pubkey → ignored; malformed content → ignored
  + warn log.
- Filter diff is a match-site insertion; prompt construction in new code.
- `just ci` green.

---

### H2 — Base-prompt capture section + runtime verification
**Size:** S · **Depends:** C1, C2, H1 · **Phase:** 4

Add to `crates/buzz-acp/src/base_prompt.md`: one row in the CLI table
(`buzz app` — `post`, `update`, `result`) and a capture section: when a
tool result declares `_meta.ui.resourceUri`, read the `ui://` template via
MCP resource access and `buzz app post` it with the tool's input/result;
when an action prompt arrives, execute and `buzz app result`. Verify MCP
resource-read support per runtime (Claude Code: yes —
ListMcpResources/ReadMcpResource; empirically check Codex and Goose) and
document the manual fallback for runtimes without it.

**Acceptance criteria**
- Prompt section follows base_prompt.md's existing voice/format.
- Runtime verification results recorded in spec §7 (table: runtime →
  resource reads → capture viability).
- Manual smoke: harness-managed Claude Code agent, prompted with a
  UI-declaring tool, posts a widget unaided (transcript attached).
- No new processes, no MCP connections from the harness (design guard —
  reviewer checklist item).

---

### E1 — Headless full-loop integration test
**Size:** M · **Depends:** C2, R2 · **Phase:** 2

In `crates/buzz-test-client/tests/e2e_mcp_apps.rs` (extends R2's file):
scripted end-to-end without desktop or LLM — post widget via CLI (C1),
publish synthetic 43100 as a "desktop" test client, run a scripted
responder that answers via `buzz app result` (C2), assert the 43101
arrives e-tagged and p-tagged correctly; assert 30178 update lands and
replaces.

**Acceptance criteria**
- Test runs under `just test` (Postgres + Redis), no LLM, no desktop.
- Asserts full addressing chain (h/e/p/instance) across all four kinds.
- Timing-robust (event-driven waits, no sleeps).

---

### E2 — Live state updates in the desktop
**Size:** M · **Depends:** D7, C2 · **Phase:** 3

Desktop subscribes to 30178 per *visible* widget instance (subscription
lifecycle tied to timeline visibility); on replacement, feed new
`toolResult` into the frame and fire the matching `AppRendererHandle`
notification. Latest-wins via D1's comparator; duplicates and out-of-order
deliveries ignored.

**Acceptance criteria**
- E2E: render widget → emit mock 30178 → widget content updates without
  user action; second stale (older created_at) 30178 → no change.
- Subscriptions torn down when the widget unmounts (no leak — assert via
  mock relay sub count) and reset on community switch.
- `just ci` green.

---

### E3 — Stock-server acceptance run
**Size:** M · **Depends:** H2, D7, E2 · **Phase:** 4

The initiative's exit test: attach an unmodified MCP Apps example server
(from `modelcontextprotocol/ext-apps` examples or a Skybridge-built one) to
a harness-managed Claude Code agent; in a real channel: agent posts the
widget unaided (H2), user clicks → agent turn → result resolves (D7/H1),
state update re-renders (E2).

**Acceptance criteria**
- Full flow demonstrated with zero per-agent custom code; screenshots of
  each stage captured locally under `test-results/` (hash-distinct).
- Runbook added to TESTING.md (how to reproduce the acceptance run).
- Defects found are filed as new issues, not quietly patched inline.

---

### E4 — Fork-hygiene audit + upstream PR preparation
**Size:** S · **Depends:** D5, E1, E3 · **Phase:** —

Verify the final diff against spec §10: every upstream file's change is at
its declared insertion point and single-line-scale; everything else in new
files. Update spec status (draft → implemented), check off §9 phasing.
Prepare the upstream PR: description, screenshots, spec link, flag-off
default emphasized. If declined upstream, the audit doubles as the rebase
contract for the fork.

**Acceptance criteria**
- `git diff main --stat` reviewed against §10 table; deviations either
  fixed or added to the table with justification.
- Spec + plan updated to reflect as-built reality.
- PR body written and committed locally as `docs/MCP_APPS_PR.md` with
  screenshot placeholders. Pushing the branch, running
  `post-screenshots.sh`, and opening the actual PR against block/buzz all
  happen only after explicit approval, per the working agreement.

---

## Sizing summary

| Size | Issues |
|---|---|
| S | I0, R1, C2, D2, D4, H2, E4 (7) |
| M | R2, R3, C1, D1, D3, D5, D6, D7, H1, E1, E2, E3 (12) |

19 issues total. No issue larger than M; anything that threatened to grow
(CLI group, frame + interactions, E2E) was split along the phase seams.
