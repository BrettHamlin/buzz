import assert from "node:assert/strict";
import test from "node:test";

import { KIND_STREAM_MESSAGE_MCP_APP } from "@/shared/constants/kinds";

import { getMcpAppMessageAnchor } from "./McpAppMessage.tsx";

const AGENT_PUBKEY = "a".repeat(64);

function message(overrides = {}) {
  return {
    id: "mcp-app-anchor",
    createdAt: 1,
    kind: KIND_STREAM_MESSAGE_MCP_APP,
    signerPubkey: AGENT_PUBKEY,
    body: "Widget fallback text",
    tags: [
      ["h", "channel-id"],
      ["instance", "weather-1"],
      ["tool", "weather"],
      [
        "blob",
        "https://relay.example/media/weather.html",
        "b".repeat(64),
        "text/html",
      ],
      ["app", JSON.stringify({ toolInput: { city: "New York" } })],
    ],
    ...overrides,
  };
}

function gate(overrides = {}) {
  return {
    featureEnabled: true,
    featureInValidatedManifest: true,
    isKnownAgentPubkey: (pubkey) => pubkey === AGENT_PUBKEY,
    ...overrides,
  };
}

test("flag off renders the plaintext fallback path", () => {
  assert.equal(
    getMcpAppMessageAnchor(message(), gate({ featureEnabled: false })),
    null,
  );
});

test("enabled MCP Apps reject a non-agent signer", () => {
  assert.equal(
    getMcpAppMessageAnchor(message({ signerPubkey: "c".repeat(64) }), gate()),
    null,
  );
});

test("enabled MCP Apps accept a known-agent signer with a typed anchor", () => {
  const anchor = getMcpAppMessageAnchor(message(), gate());

  assert.equal(anchor?.id, "mcp-app-anchor");
  assert.equal(anchor?.pubkey, AGENT_PUBKEY);
  assert.equal(anchor?.tool, "weather");
});

test("missing validated manifest membership and schema-invalid anchors fall back", () => {
  assert.equal(
    getMcpAppMessageAnchor(
      message(),
      gate({ featureInValidatedManifest: false }),
    ),
    null,
    "an empty validated manifest must not use the stable-feature fail-open path",
  );
  assert.equal(
    getMcpAppMessageAnchor(message({ tags: [["h", "channel-id"]] }), gate()),
    null,
    "invalid anchor schema must preserve the plaintext fallback",
  );
});
