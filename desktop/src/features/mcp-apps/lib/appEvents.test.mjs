import assert from "node:assert/strict";
import test from "node:test";

import {
  compareMcpAppStateLatest,
  MAX_MCP_APP_PAYLOAD_BYTES,
  parseMcpAppActionResult,
  parseMcpAppAnchor,
  parseMcpAppState,
} from "./appEvents.ts";
import {
  KIND_MCP_APP_ACTION,
  KIND_MCP_APP_ACTION_RESULT,
  KIND_MCP_APP_STATE,
  KIND_STREAM_MESSAGE_MCP_APP,
} from "@/shared/constants/kinds";

const SHA256 = "a".repeat(64);

function event(overrides = {}) {
  return {
    id: "event-id",
    pubkey: "agent-pubkey",
    created_at: 100,
    kind: KIND_STREAM_MESSAGE_MCP_APP,
    content: "MCP App unavailable.",
    tags: [
      ["h", "channel-id"],
      ["instance", "instance-id"],
      ["tool", "weather"],
      [
        "blob",
        "https://relay.example.test/widgets/weather.html",
        SHA256,
        "text/html",
      ],
      ["app", '{"toolInput":{"city":"New York"},"toolResult":{"temp":72}}'],
    ],
    ...overrides,
  };
}

function assertFailure(result, code) {
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, code);
}

test("parseMcpAppAnchor parses a well-formed widget anchor", () => {
  const result = parseMcpAppAnchor(event());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, {
    id: "event-id",
    pubkey: "agent-pubkey",
    createdAt: 100,
    channelId: "channel-id",
    instance: "instance-id",
    tool: "weather",
    blob: {
      url: "https://relay.example.test/widgets/weather.html",
      sha256: SHA256,
      mime: "text/html",
    },
    app: { toolInput: { city: "New York" }, toolResult: { temp: 72 } },
    fallback: "MCP App unavailable.",
  });
});

test("parseMcpAppAnchor requires its instance, widget blob, and app tags", () => {
  for (const tagName of ["instance", "blob", "app"]) {
    const result = parseMcpAppAnchor(
      event({ tags: event().tags.filter((tag) => tag[0] !== tagName) }),
    );
    assertFailure(result, "missing_tag");
  }
});

test("parseMcpAppAnchor rejects junk app JSON without throwing", () => {
  const result = parseMcpAppAnchor(
    event({
      tags: event().tags.map((tag) =>
        tag[0] === "app" ? ["app", "not-json"] : tag,
      ),
    }),
  );
  assertFailure(result, "invalid_json");
});

test("parseMcpAppAnchor enforces the payload bound at n and n + 1 bytes", () => {
  const atLimit = `{"x":"${"x".repeat(MAX_MCP_APP_PAYLOAD_BYTES - 8)}"}`;
  const overLimit = `${atLimit}x`;
  const within = parseMcpAppAnchor(
    event({
      tags: event().tags.map((tag) =>
        tag[0] === "app" ? ["app", atLimit] : tag,
      ),
    }),
  );
  assert.equal(within.ok, true);

  const beyond = parseMcpAppAnchor(
    event({
      tags: event().tags.map((tag) =>
        tag[0] === "app" ? ["app", overLimit] : tag,
      ),
    }),
  );
  assertFailure(beyond, "oversized_payload");
});

test("parseMcpAppAnchor rejects invalid widget blob URLs and SHA-256 values", () => {
  const invalidUrl = parseMcpAppAnchor(
    event({
      tags: event().tags.map((tag) =>
        tag[0] === "blob"
          ? ["blob", "javascript:alert(1)", SHA256, "text/html"]
          : tag,
      ),
    }),
  );
  assertFailure(invalidUrl, "invalid_tag");

  const invalidSha = parseMcpAppAnchor(
    event({
      tags: event().tags.map((tag) =>
        tag[0] === "blob"
          ? ["blob", "https://relay.example.test/widget", "bad", "text/html"]
          : tag,
      ),
    }),
  );
  assertFailure(invalidSha, "invalid_tag");
});

test("parseMcpAppAnchor chooses the four-element widget blob over a result blob", () => {
  const result = parseMcpAppAnchor(
    event({
      tags: [
        ["h", "channel-id"],
        ["instance", "instance-id"],
        ["tool", "weather"],
        [
          "blob",
          "https://relay.example.test/result.json",
          "b".repeat(64),
          "application/json",
          "result",
        ],
        ["blob", "https://relay.example.test/widget.html", SHA256, "text/html"],
        ["app", "{}"],
      ],
    }),
  );
  assert.equal(result.ok, true);
  if (result.ok)
    assert.equal(
      result.value.blob.url,
      "https://relay.example.test/widget.html",
    );
});

test("parseMcpAppAnchor rejects a result blob masquerading as the only widget blob", () => {
  const result = parseMcpAppAnchor(
    event({
      tags: event().tags.map((tag) =>
        tag[0] === "blob" ? [...tag, "result"] : tag,
      ),
    }),
  );
  assertFailure(result, "missing_tag");
});

test("parseMcpAppState and parseMcpAppActionResult parse inline payloads", () => {
  const state = parseMcpAppState(
    event({
      id: "state-id",
      kind: KIND_MCP_APP_STATE,
      content: '{"toolResult":{"temp":73},"notifications":["updated"]}',
      tags: [["d", "instance-id"]],
    }),
  );
  assert.equal(state.ok, true);
  if (state.ok) {
    assert.deepEqual(state.value.payload, {
      source: "inline",
      value: { toolResult: { temp: 73 }, notifications: ["updated"] },
    });
  }

  const result = parseMcpAppActionResult(
    event({
      id: "result-id",
      kind: KIND_MCP_APP_ACTION_RESULT,
      content: '{"content":[{"type":"text","text":"done"}]}',
      tags: [
        ["h", "channel-id"],
        ["e", "action-id"],
        ["instance", "instance-id"],
      ],
    }),
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.actionId, "action-id");
    assert.deepEqual(result.value.payload, {
      source: "inline",
      value: { content: [{ type: "text", text: "done" }] },
    });
  }
});

test("compareMcpAppStateLatest uses created_at then id", () => {
  assert.ok(
    compareMcpAppStateLatest(
      { createdAt: 100, id: "a" },
      { createdAt: 101, id: "z" },
    ) < 0,
  );
  assert.ok(
    compareMcpAppStateLatest(
      { createdAt: 100, id: "a" },
      { createdAt: 100, id: "b" },
    ) < 0,
  );
});

test("MCP App kind constants remain pinned to relay literals", () => {
  assert.equal(KIND_STREAM_MESSAGE_MCP_APP, 40009);
  assert.equal(KIND_MCP_APP_STATE, 30178);
  assert.equal(KIND_MCP_APP_ACTION, 43100);
  assert.equal(KIND_MCP_APP_ACTION_RESULT, 43101);
});
