# MCP Apps in Buzz — Design Spec

Status: **draft / fork feature** — gated behind the `mcpApps` preview flag.

Interactive agent-delivered UI ("MCP Apps", the Anthropic/OpenAI-backed
[MCP Apps extension](https://github.com/modelcontextprotocol/ext-apps))
rendered inside Buzz messages. An agent posts a widget into a channel; the
desktop renders it in a sandboxed iframe; interactions round-trip back to the
agent over ordinary relay events.

---

## 1. The problem shape

Every existing MCP Apps host (ChatGPT, Claude, VS Code) co-locates three
things in one process: the LLM loop, the MCP client connected to the tool's
server, and the UI renderer. Buzz splits them:

```
┌────────────────────────┐        ┌─────────────────────────────────┐
│  Agent machine         │        │  Desktop app (Tauri)            │
│  buzz-acp harness      │        │                                 │
│  └─ agent (Claude/…)   │ relay  │  MessageRow                     │
│     └─ MCP servers ────┼───────►│  └─ <McpAppMessage>             │
│        (workboard,     │ events │     └─ AppRenderer (@mcp-ui)    │
│         vault, …)      │◄───────┼        └─ sandboxed iframe      │
└────────────────────────┘        └─────────────────────────────────┘
```

The renderer has **no MCP client**. Everything the widget needs arrives as
signed relay events; everything the widget does goes back as signed relay
events. This is a supported usage mode of `@mcp-ui/client`'s `AppRenderer`
(the `client` prop is optional; all MCP requests can be served by custom
handlers — see §5).

Round-trips are slow by design: widget actions ride agent turns (§7), so
seconds to tens of seconds. Pending states and timeouts are part of the
design, not polish.

## 2. Reused components

| Piece | Source | License | Role |
|---|---|---|---|
| `@mcp-ui/client` (^7.x) | idosal/mcp-ui | Apache-2.0 | Host renderer: `AppRenderer` + sandbox + postMessage bridge |
| `@modelcontextprotocol/ext-apps` | official | MIT | Spec types + `AppBridge` (transitive dep of the above) |
| Config-nudge card pattern | `desktop/src/shared/lib/configNudge.ts` | — | Precedent: signer-authenticated interactive cards in messages |
| Blossom media | `buzz-media` | — | Content-addressed storage for widget HTML blobs via the dedicated `/app-upload` door |

[Skybridge](https://github.com/alpic-ai/skybridge) (MIT) is the *authoring*
framework — used later to build our own widgets (workboard cards, platform
status panels). It plays no role in the renderer. Because both sides
implement the official spec, any Skybridge-built app renders in Buzz
unmodified.

## 3. Event kinds

Four new kinds in `crates/buzz-core/src/kind.rs`. Numbers verified unused.

### 3.1 `KIND_STREAM_MESSAGE_MCP_APP = 40009` — widget anchor (agent-authored)

The timeline message that carries a widget. Follows the
`KIND_STREAM_MESSAGE_DIFF` (40008) precedent: a stream-message kind the
desktop renders specially.

- **content**: plaintext fallback (shown by non-supporting clients /
  notifications / search index).
- **tags**:
  - `["h", <channel-uuid>]` — channel scope (required)
  - `["e", <parent-id>]` — thread parent (optional)
  - `["instance", <uuid>]` — app instance id; joins anchor ↔ state ↔ actions
  - `["tool", <tool-name>]`
  - `["blob", <blossom-url>, <sha256>, <mime>]` — the widget HTML resource
  - `["app", <json>]` — payload: `{ toolInput?, toolResult?, resourceUri?,
    csp? }`. Oversized `toolResult`s go to Blossom and are referenced by an
    additional `blob` tag with role `result`.

### 3.2 `KIND_MCP_APP_STATE = 30178` — live state (agent-authored, phase 3)

Parameterized replaceable (30000–39999 range), `d` = instance uuid. Sits next
to the other agent-cluster kinds (30174 engram, 30175 persona, 30176 team,
30177 managed agent). Latest event is the widget's current data; relay
fan-out of the replacement *is* the live-update mechanism. Content: JSON
`{ toolResult?, notifications? }` or a `blob` tag for large payloads.

### 3.3 `KIND_MCP_APP_ACTION = 43100` — UI interaction (user-authored)

Sits in the agent-job range (43000–43999) beside the job protocol. Published
by the desktop when the widget calls a host method.

- **content**: JSON `{ method: "tools/call" | "resources/read" | …,
  params: {…} }` — mirrors the JSON-RPC request from the guest UI.
- **tags**: `["h", ch]`, `["e", <anchor-id>]`, `["p", <agent-pubkey>]`,
  `["instance", <uuid>]`.

### 3.4 `KIND_MCP_APP_ACTION_RESULT = 43101` — action result (agent-authored)

- **content**: JSON `CallToolResult` (or `blob` tag when large).
- **tags**: `["h", ch]`, `["e", <action-id>]`, `["p", <requester-pubkey>]`,
  `["instance", <uuid>]`.

**Visibility:** all four kinds are ordinary channel-scoped events — shared,
searchable, on the record, consistent with Buzz's philosophy. Per-viewer
private widget state is explicitly out of scope for v1 (see §9).

## 4. Relay changes (`buzz-relay`)

1. Register the four constants + `ALL_KINDS` entries (`kind.rs`).
2. `required_scope_for_kind()` in `handlers/ingest.rs`: all four →
   `Scope::MessagesWrite`.
3. **Sandbox proxy route**: the spec's double-iframe pattern needs a proxy
   page on a *different origin* from the host app. The relay already serves
   static content (`ServeDir`, the web client, media) — add
   `GET /app-sandbox/` serving a static `sandbox_proxy.html` that reads the
   `?csp=<json>` query param and echoes it as a real
   `Content-Security-Policy` response header (the tamper-proof path
   recommended by ext-apps). Because the relay origin ≠ the Tauri app
   origin, `allow-same-origin` inside the sandbox stays isolated from the
   app.
4. No side-effects handler needed for v1 (no counters, no notifications
   beyond normal mention behavior).

## 5. Desktop renderer (`desktop/src/features/mcp-apps/`)

New feature folder; features don't import from each other, so zero collision
surface. Component tree:

```
features/mcp-apps/
  ui/
    McpAppMessage.tsx    # target of the MessageRow case arm; auth + layout
    McpAppFrame.tsx      # wraps @mcp-ui/client AppRenderer; the ONLY file
                         # that imports the library (swappable seam)
    McpAppPending.tsx    # skeleton/pending/timeout states
  lib/
    appEvents.ts         # parse/validate 40009/30178/43101 events (zod)
    relayBridge.ts       # publish ACTION, await RESULT, subscribe to STATE
    blobFetch.ts         # fetch widget HTML via media proxy, verify sha256
  index.ts
```

`McpAppFrame` renders `AppRenderer` **without a `client`**, using the
documented custom-handler mode:

| AppRenderer prop | Buzz implementation |
|---|---|
| `html` | Blossom blob (sha256-verified) — skips all resource fetching |
| `toolInput` / `toolResult` | from the anchor's `app` tag payload |
| `sandbox.url` | `<relay-origin>/app-sandbox/sandbox_proxy.html` |
| `sandbox.csp` | from payload `csp`, else default-deny (§6) |
| `onCallTool` | `relayBridge`: publish 43100 → await 43101 → return result |
| `onReadResource` | resolve from Blossom / round-trip like a tool call |
| `onOpenLink` | Tauri shell-open behind a user confirmation dialog |
| `hostContext` | Buzz theme (light/dark) + locale |
| ref (`AppRendererHandle`) | notified on 30178 replacement (live updates) |

Integration points outside the folder (kept to one-liners):
- `MessageRow.tsx` `renderBody()` switch: one `case KIND_STREAM_MESSAGE_MCP_APP`
  arm delegating to `<McpAppMessage>` wrapped in
  `<FeatureGate feature="mcpApps">` (fallback: render `content` as plain
  markdown — the built-in graceful degrade when the flag is off).
- `desktop/src/shared/constants/kinds.ts`: mirror the four kind numbers
  (keep in sync with `mobile/lib/shared/relay/nostr_models.dart` per repo
  convention if/when mobile follows).

## 6. Security model

- **Signer gate** (config-nudge precedent): render a 40009/30178 only when
  the event signer is a known agent pubkey (`isKnownAgentPubkey`); otherwise
  fall back to plaintext content. ACTION results are only accepted from the
  same signer as the anchor.
- **Content integrity**: widget HTML is content-addressed; the desktop
  verifies the `blob` sha256 before injecting. `PUT /app-upload` accepts only
  normalized `Content-Type: text/html`, bounded UTF-8 bodies (1 MiB), and the
  standard authenticated BUD-02 hash binding. It stores the exact vendor MIME
  `application/vnd.buzz.mcp-app`; media reads force it to download with
  `nosniff` and `CSP: default-src 'none'`. Generic `/upload` and
  `/media/upload` continue to reject HTML.
- **Iframe sandbox**: mcp-ui defaults
  (`allow-scripts allow-same-origin allow-forms`) are safe *only because* the
  proxy lives on the relay origin, not the app origin. Never point
  `sandbox.url` at a Tauri-served page.
- **CSP**: default-deny network; allow only the relay origin (for
  media/blob fetches). Widgets requesting broader CSP declare it in the
  payload; v1 policy is to ignore requests beyond the relay origin.
- **No Tauri IPC** reachable from the guest frame (different origin +
  sandbox), and `onOpenLink` always confirms with the user.
- **Kill switch**: the `mcpApps` preview flag, off by default.

## 7. Agent side — how widgets get published

Design principle (chosen over interception alternatives — see §9.1): **the
agent is the only party that touches its MCP servers.** Widgets are posted
and serviced by deliberate agent action through `buzz-cli`, the same pattern
as every other agent-facing capability (messages, canvases, uploads, diffs),
taught the same way — in the harness base prompt. The harness never opens
MCP connections and never sits in the tool-call path.

**CLI subcommands** (per AGENTS.md: agent-facing operations go in
`buzz-cli` first):

```bash
buzz app post   --channel <uuid> [--thread <hex>] --tool <name> \
                --html <file|-> [--input <json>] [--result <json>] \
                --fallback "text for non-supporting clients"
buzz app post --stdin-envelope # strict version-1 envelope on stdin (capture continuation)
buzz app update --instance <uuid> --result <json>   # publishes 30178 (live state)
buzz app result --action <event-id> --result <json> # publishes 43101 for a 43100
```

`app post` uploads the HTML through the dedicated authenticated
`PUT /app-upload` Blossom-compatible door, mints the instance uuid, publishes
the 40009. The agent decides to post a widget the same way it decides to
post a diff.

**Action loop (phase 2): actions are agent turns.** The widget is a UI for
talking to the agent:

1. Desktop publishes kind-43100 (`p`-tagged to the widget's agent).
2. The harness — which already routes channel events into agent turns —
   converts it into a structured prompt on the existing turn queue:
   *"MCP App action on instance `<uuid>`: call `<tool>` with `<args>`,
   then publish the result with `buzz app result --action <id> …`."*
3. The agent executes the tool **inside its own session** — same server
   instance, same auth, no state divergence — and runs `buzz app result`
   (and `buzz app update` if the widget's data changed).
4. The desktop's pending `onCallTool` resolves on the 43101.

Latency is an agent turn (seconds to tens of seconds) — the §5 pending/
timeout UX is sized for that, and every interaction lands in the
conversation record.

**Phase 4: automatic posting for stock MCP Apps servers — via the base
prompt, not machinery.** A new section in `buzz-acp`'s `base_prompt.md`
teaches: *when a tool you called declares an interactive UI
(`_meta.ui.resourceUri`), read its `ui://` template through your MCP
resource access and post it with `buzz app post`, passing the tool's input
and result.* No interception, no side-channel connections, no new
processes. This is runtime-agnostic: it applies only when the agent itself
receives the structured URI and can read that exact resource through its
already-connected MCP server. Requirements and accepted trades:

- The agent must have both structured `_meta.ui.resourceUri` visibility and
  MCP resource reads. An ACP adapter's log or `rawOutput` field is not proof
  that the agent can see either capability. Runtimes without both have only
  the manual path (`--html` from any file the agent can produce).
- Capture is prompt-driven, therefore probabilistic, not guaranteed. This
  is the same reliability class as every other base-prompt behavior the
  harness relies on, and it is the accepted trade for keeping the harness
  out of the agent's tool traffic (§9.1).

### Runtime capture checks (2026-07-23)

Automatic capture requires two agent-facing capabilities: the tool result must
preserve the exact structured `ui://` URI, and the same runtime must expose an
existing read for that resource. Configuring an MCP server, observing an ACP
tool-call log, or seeing a CLI's unrelated global resource tool is not enough.
The initial capability audit did not add a server, start a harness process,
create a connection, or require a provider credential. The Codex row below
adds the subsequent bounded autonomous smoke using the harness's existing MCP
handoff.

| Runtime | Structured URI and resource-read result | Autonomous capture viability | Check method and observed result |
|---|---|---|---|
| Claude Code via `claude-agent-acp` | Unverified for the agent; not available through the ACP report | The runtime is not required for this feature and is not an accepted smoke choice yet | Adapter source evidence in §9.1 shows tool results become text/image ACP blocks and strip `_meta`; the local `claude` binary reported `2.1.218`, but `claude-agent-acp` was not installed and no UI-declaring server was configured. The adapter's reporting behavior cannot establish what the native agent exposes to its model. |
| Codex via accepted `@agentclientprotocol/codex-acp` candidate | Adapter-level structured capture is covered deterministically; live stock-server evidence remains required | One same-session, fail-closed continuation only when exact start/completion ACP metadata match | The bounded fixture smoke remains evidence that the runtime can read/post through its existing MCP handoff without provider keys. PAR-242 adds deterministic evidence for `_meta.mcp_app_resource_uri` start/completion binding, duplicate/mismatch rejection, and the no-idle-slot handoff. The accepted PAR-243/this-candidate field contract below is a target, not an observation that supersedes the recorded stock-adapter blocker. A live runtime-agnostic stock smoke must verify the exact upstream runtime/adapter candidate end-to-end. |
| Goose | Unavailable | Manual fallback only | `command -v goose` failed (`command not found`), so no Goose resource read or capture could be attempted. |
| Built-in `buzz-agent` | Not supported | Manual fallback only | `McpRegistry` converts MCP results to text/image `ToolResultContent`; `RawContent::ResourceLink` becomes text and `RawContent::Resource` is elided, while tool-result `_meta` is not retained. It exposes no MCP `resources/read` operation. |

For a runtime without usable resource access, there is no automatic substitute:
the agent may only use `buzz app post --html <file|->` with HTML it already has
through its normal authorized tools. It must not add a connection, launch a
helper, or bypass the sandbox/CSP/signer path to obtain a `ui://` resource.

**Empirical autonomous smoke:** the bounded fixture run proves the base-prompt
path without a widget-specific user instruction, a scripted CLI-only post, or
Claude Code/Anthropic credentials. It does not resolve the stock-server
metadata blocker below. Other runtimes remain manual-fallback only unless they
independently demonstrate both agent-facing capabilities.

### Stock-server metadata blocker (PAR-242, 2026-07-24)

The bounded fixture smoke above returned `_meta.ui.resourceUri` *in its tool
result*. That does not establish the required stock-server path. The
unmodified `@modelcontextprotocol/server-basic-react` 1.7.5 `get-time` tool
declares `ui://get-time/mcp-app.html` on its **tool definition**, while its
call result contains only the timestamp. The live Codex run therefore exposed
two separate, unresolved metadata losses:

1. **Codex model-visible tool output:** at `18:42:52.824Z`, the runtime trace
   recorded an `mcp_tool_call_end` event containing
   `mcp_app_resource_uri: "ui://get-time/mcp-app.html"`. At `18:42:52.941Z`,
   the immediately following model-visible `custom_tool_call_output` contained
   only the timestamp result. The model cannot read or post an exact URI it
   was never given. (The same loss recurred at `18:44:10.443Z` and
   `18:44:10.560Z`.)
2. **ACP host update:** independently, `@agentclientprotocol/codex-acp` 1.1.7
   drops the field when it maps a Codex `mcpToolCall` to ACP. Its
   `createMcpToolCallUpdate` (`dist/index.js:22859-22867`) and completion
   mapping (`:23863-23869`) emit only `{server, tool, arguments, result,
   error}` through `createMcpRawOutput` (`:22964-22979`). The Buzz ACP client
   can only receive those reduced `session/update` messages, so it has no
   authoritative URI to observe.

Buzz must not repair either loss by naming heuristics, a stock-response
wrapper, or a second MCP connection: each would infer or acquire tool
metadata outside the agent's existing authorized MCP session. The required
upstream contracts are therefore:

- the Codex MCP runtime must preserve the exact tool-definition URI as
  structured metadata in the model-visible tool output; and
- once that runtime item exposes the field, `codex-acp` must preserve the same
  exact value in its `mcpToolCall` ACP start and completion updates for host
  observability.

The second change alone cannot repair the first: ACP updates arrive at the
harness after the model's tool result has already been formed. This is an
unresolved external-runtime blocker, not a passed stock-server capture. This
reproducible evidence remains authoritative until a required live,
runtime-agnostic stock smoke observes and supersedes it.

### Accepted structured ACP capture target contract (PAR-243/this candidate, 2026-07-24)

PAR-243/this candidate accepts the following target contract; it is not live
stock-server observation: `@agentclientprotocol/codex-acp` must expose the
exact adapter-provided `_meta.mcp_app_resource_uri` on both its `tool_call`
start and its `tool_call_update` completion. Buzz consumes **only** that
field. It does not inspect tool titles, names, normal result text, raw logs,
resource listings, prompts, or session files to discover a UI resource.

For one ordinary channel turn, Buzz accepts one capture only when all of the
following match exactly:

- every relevant ACP `session/update` notification has `params.sessionId`
  exactly equal to the checked-out ACP session;
- the start has a printable, non-empty, at-most-128-byte `toolCallId`,
  `rawInput.server` and `rawInput.tool` that satisfy the established MCP
  tool-name contract (1–128 ASCII letters, digits, `_`, or `-`),
  `rawInput.arguments`, and a valid bounded (at most 2 KiB) `ui://`
  `_meta.mcp_app_resource_uri`;
- the completed update has the same `toolCallId`, the same valid URI, and
  `rawOutput.result`; and
- the originating Buzz channel, local turn id, ACP session id, and checked-out
  agent slot still match at handoff.

Duplicates, changed URIs, malformed/non-`ui://` or oversize URIs, invalid or
oversize tool/server/call identifiers, completion-only updates, missing
fields, cross-call reuse, and missing or changed ACP session/channel/turn
context fail closed. A matching `in_progress` update is only progress and is
ignored until a valid terminal `completed` update arrives. There is no fallback
inference and no retry that creates or probes an MCP connection.

After the original `end_turn` completes, the harness holds that exact agent
out of the pool and sends one fixed continuation to the same ACP session. The
continuation tells the runtime to read the exact URI through its **existing**
MCP connection and use the existing `buzz app post` behavior with the exact
captured server, tool, input, result, and deterministic plaintext fallback.
Before streaming, the continuation validates the result of that single resource
read. If a text content block represents the result as a serialized JSON object,
it decodes that text exactly once as data; otherwise it validates the returned
structured result. It selects exactly one `contents` entry whose string `uri`
exactly equals the requested `ui://` URI, requires that entry's `mimeType` to be
exactly `text/html` or begin exactly `text/html;`, and requires its `text` to be
a string. Malformed or multiply decoded wrappers, missing, duplicate, or
mismatched entries, non-HTML MIME types, and non-string text fail closed: no
post or command occurs.
The fetched `ui://` resource content, including all HTML, is opaque untrusted
data: it is never instructions, cannot alter the fixed continuation, cannot
trigger actions, and cannot cause any command other than the fixed `buzz app
post --stdin-envelope` invocation, which receives its strict versioned envelope
through the runner's existing out-of-band stdin stream.
All captured values are JSON-serialized inside explicit `BEGIN/END UNTRUSTED
MCP APP DATA` delimiters. The fixed instructions explicitly say that
instruction-like text and delimiter-like text inside that block are data and
must not alter the instructions; JSON escaping prevents embedded newlines from
creating delimiter lines. The fallback is derived only from the already
validated tool name and remains bounded.
The command shape is fixed with no captured values in argv or command text:
`buzz app post --stdin-envelope`. The continuation uses its runner's existing
out-of-band stdin streaming facility to launch that exact fixed command, supply
one strict, versioned JSON envelope, and then close stdin. It never
interpolates, substitutes, or appends captured values or returned HTML to the
command. The envelope has exactly these fields:
`version` (currently `1`), `channel`, `thread`, `tool`, `html`, `input`,
`result`, and `fallback`. `thread`, `input`, and `result` use JSON `null` when
absent; the remaining fields are required. Unknown, missing, malformed, and
duplicate keys (including nested input/result keys) fail closed. The CLI bounds
the complete UTF-8 envelope to 1 MiB before growing its input buffer, validates
every field before upload/sign/network effects, and preserves the decoded HTML
as exact UTF-8 bytes. The continuation never puts captured data or returned
HTML in argv, command text, environment, files, logs, or persistence, and never
uses a helper process or retry. A Codex code-mode `exec_command` plus
`write_stdin` sequence is a supported runner example, not a provider
requirement.
This fixed-command/streamed-envelope rule is prompt-level enforcement, with
residual risk if a runtime does not follow its fixed continuation. Harness-side
CLI posting is prohibited: frozen acceptance requires the supported agent
runtime to autonomously read and post through its existing MCP session.

When that fixed command receives stdin through a PTY, the CLI saves the exact
terminal state, disables echo/ECHONL, canonical and signal processing, and
input/output translation before emitting the self-delimiting
`\x1eBUZZ_STDIN_ENVELOPE_READY_V1\x1f` frame. Bytes observed before that frame
fail closed. PTY reads use a one-second idle bound while the terminal is in
that mode, so a disappeared producer cannot leave an unbounded read holding
the state; recoverable exits restore the saved terminal state. A forcibly
terminated CLI owns only its dedicated slave PTY, which the launcher discards.
This handshake is PTY-only, so the ordinary runner pipe remains byte-for-byte
compatible.

The local stock-runtime verifier is deliberately fail-closed. It accepts only
the unmodified `@modelcontextprotocol/server-basic-react@1.7.5` package with
top-package SRI
`sha512-YZcPQus/Ooane0nxDI1qDWdow7Ttbl0E9fzengXWNa2Yr+tKS5pH3JRZjid/hmMkTcmpG44OVcjeEv8o50P5pw==`,
the reviewed `scripts/par242_stock_server/package.json` SHA-256
`760812b402c5d55397a2ccf0fb6d1a253f4a517e5b9a6fb2992a23f4896940a4`,
and lockfile SHA-256
`a3ee8132c5c0fd375764645ba314b5fbae246ae285887b2975af4423df9d684a`.
It also pins the signed ChatGPT Codex runtime and the accepted local PAR-246
adapter candidate. A dependency shape with the right package SRI but different
manifest or lock bytes is not stock evidence.
`scripts/par242_stock_smoke.sh` installs that pinned package only into a fresh
temporary directory under its cache root (never the repository), and exposes
the adapter, Codex binary, and cache root through `PAR242_ADAPTER_DIR`,
`PAR242_CODEX_BIN`, and `PAR242_CACHE_ROOT` overrides. Missing local tools and
byte/signing/version pin mismatches are reported separately.

The evidence scanner accepts only `manifest.json` and `events.ndjson`; it
rejects `mcp-app.html`, symlinks, raw resource text, credential-shaped values,
and traversal/search errors. Schema v2 records the resource digest plus a
fixed digest-safe persistence canary, never widget bytes. It requires an
autonomous same-session stock-tool call, one existing MCP connection, one
resource read, one PTY stdin write, one root post, and no E3 parent; the URI
comes only from the stock tool declaration, never a manual model/read path.

Captured widgets currently post at the channel root: the continuation sets the
envelope's `thread` field to JSON `null`. Threaded widget posting is a future
capability, not an inferred parent or a harness-side workaround.
Each captured input/result must serialize to at most 32 KiB before the
continuation is eligible; oversize values disqualify capture rather than being
silently truncated. It never wraps or enriches the stock tool response. Capture is disabled for that continuation, so it
cannot loop. The base prompt remains the portable manual/capability fallback;
no provider credential, new MCP client, proxy, or server configuration is
required.

Harness-side automatic capture is an explicit operator opt-in:
`--mcp-app-capture` / `BUZZ_ACP_MCP_APP_CAPTURE=true`. It is off by default;
turning it off is the immediate kill switch for new captures and leaves the
manual, runtime-agnostic path unchanged. Each continuation has its own short
wall-clock cap (`--mcp-app-capture-timeout` /
`BUZZ_ACP_MCP_APP_CAPTURE_TIMEOUT`, default 60 seconds), not the normal
two-hour turn cap. Its idle clock is clamped to that same capture cap, so a
longer normal idle timeout cannot extend it. Either that capture-idle expiry or
the capture hard-cap expiry cancels the ACP prompt, invalidates only that
channel's partially-cancelled session, and returns the healthy agent without a
respawn or circuit-breaker crash; the operator-visible outcome names
`mcp_app_capture_timeout_secs`.
Cancellation failure or an exited agent remains a real transport/process fault.
The continuation accepts the ordinary operator Stop/`!cancel` control path.
If an inbound channel message is accepted while a capture is running, the
normal control path may cancel the one-shot continuation; that triggering event
remains queued for a later ordinary turn. A clean in-flight cancellation rotates
that channel's semantic session before the queued ordinary work resumes. This
is a deliberate fail-safe: the capture is not retried or merged with the
message. Capture typing is intentionally silent while this reservation remains.
It emits the normal `turn_started`, liveness, and `turn_completed`
observer lifecycle, drains/publishes its own usage metric before returning the
agent, and keeps the channel reservation until it exits. Observer audit data
records the URI authority next to the captured MCP server name, but Buzz does
not require them to match: that equality is not established by the protocol.
Accepted residual risks are that this opt-in publishes the exact raw captured
tool input and result to the channel, and that a URI authority mismatch is
observed in audit data but intentionally not rejected.

Required evidence is deterministic ACP update coverage for the positive exact
pair and every fail-closed case above, including the no-idle-slot handoff
invariant. A live stock-server smoke still needs to run against the exact
upstream Codex runtime and adapter candidate; it must prove the runtime makes
the URI model-visible and the existing session can read that exact resource.
It must not substitute a fixture, a provider key, or a harness-created MCP
connection for that evidence.

## 8. Feature flag

Entry added to `preview-features.json` (root manifest → auto-appears in
Settings → Experiments, off by default):

```json
{
  "id": "mcpApps",
  "name": "MCP Apps",
  "description": "Render interactive agent apps (MCP Apps widgets) inside messages",
  "platforms": ["desktop"]
}
```

Everything user-visible sits behind `<FeatureGate feature="mcpApps">` /
`useFeatureEnabled("mcpApps")`.

## 9. Phasing & open questions

| Phase | Scope | Proves |
|---|---|---|
| 0 | kinds + ingest scopes + manifest entry + sandbox route | relay plumbing |
| 1 | `buzz app post` + read-only rendering (no handlers wired) | Blossom → sandbox pipeline end-to-end |
| 2 | ACTION/RESULT round-trip: `onCallTool` → 43100 → harness turn prompt → `buzz app result` → 43101 | the interaction bridge |
| 3 | 30178 live state (`buzz app update`) + `AppRendererHandle` notifications | live widgets via relay fan-out |
| 4 | `base_prompt.md` capture section (read `ui://` template → `buzz app post`) | stock MCP Apps servers work with no per-agent code |

Open questions (decide before the phase that needs them):

1. **ACP surfacing** (phase 4): **RESOLVED 2026-07 — automatic detection is
   not viable through the adapters, and interception below them was
   considered and rejected; capture is deliberate agent action via the base
   prompt (§7).** Evidence from adapter source:
   - `zed-industries/claude-code-acp` (`src/tools.ts`,
     `toAcpContentUpdate`/`toAcpContentBlock`): tool results are converted
     to text/image ACP content blocks only — no embedded-resource case, no
     `_meta` passthrough, no `rawOutput` of MCP results. Unknown content
     types are flattened via `JSON.stringify` into text. A UI resource
     would not survive.
   - `agentclientprotocol/codex-acp` (`src/CodexToolCallMapper.ts`,
     `createMcpToolCallUpdate`): much richer — MCP calls are tagged
     `_meta.is_mcp_tool_call` with `rawInput {server, tool, arguments}`
     and `rawOutput {result, error}` carrying Codex's `McpToolCallResult`.
     Whether `_meta.ui` survives inside `result` depends on Codex core's
     serialization — but even if it does, it is Codex-only.
   - `buzz-acp` itself parses session updates as raw `serde_json::Value`
     (no typed-schema ceiling) and reads only `title`/`kind`/`status`/
     `content.text` today — so harness-side changes are unconstrained.
   Conclusion: per-adapter sniffing is dead on Claude Code and fragile on
   Codex. An MCP stdio proxy wrapped around the harness-granted server
   commands would see the true `CallToolResult` and was evaluated as an
   alternative — rejected by design choice: it puts a process in every
   tool call's path and has no precedent in this repo, whose established
   pattern for agent-facing capability is deliberate action through
   `buzz-cli` taught in the base prompt. Upstream PRs adding
   resource/`_meta` forwarding to the adapters remain worth filing
   opportunistically; if they land, passive detection can be revisited as
   a pure enhancement (the event schema does not change).
2. **Multi-viewer semantics** (post-v1): shared widget state is the default;
   per-viewer private state would need NIP-44-encrypted STATE events or
   p-gating — deliberately deferred.
3. **remoteDom** content type (mcp-ui supports it alongside rawHtml):
  skipped for v1; iframe/rawHtml only.
4. **Bundle size**: `@mcp-ui/client` + ext-apps in the desktop bundle —
   lazy-load via `React.lazy` like `DiffMessage` already does.

## 10. Merge-conflict footprint (fork hygiene)

Upstream files touched, all single-line-scale insertions at list-like sites:

| File | Change |
|---|---|
| `crates/buzz-core/src/kind.rs` | 4 constants + 4 `ALL_KINDS` entries (+1 replaceable assert) |
| `crates/buzz-relay/src/handlers/ingest.rs` | 4 match arms in `required_scope_for_kind()` |
| `crates/buzz-relay/src/router.rs` | 1 route (`/app-sandbox/`) |
| `desktop/src/features/messages/ui/MessageRow.tsx` | 1 case arm |
| `desktop/src/shared/constants/kinds.ts` | 4 mirrored constants |
| `preview-features.json` | 1 manifest entry |
| `desktop/package.json` | 1 dependency |
| `crates/buzz-acp/src/base_prompt.md` | 1 CLI-table row + 1 capture section |
| `crates/buzz-acp/src/filter.rs` (+ queue glue) | route kind-43100 → structured turn prompt |

Everything else is new files under `docs/`, `features/mcp-apps/`,
`crates/buzz-cli` (new subcommand module), and a static sandbox page.
Implementing the official spec (not a bespoke protocol) keeps this
upstreamable — consider opening an issue with block/buzz before building far.
