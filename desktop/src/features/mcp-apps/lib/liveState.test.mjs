import assert from "node:assert/strict";
import test from "node:test";

import { KIND_MCP_APP_STATE } from "@/shared/constants/kinds";

import { subscribeMcpAppLiveState } from "./liveState.ts";

const anchor = {
  id: "anchor-id",
  pubkey: "anchor-pubkey",
  createdAt: 100,
  instance: "weather-instance",
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function state({
  id,
  pubkey = anchor.pubkey,
  createdAt,
  instance = anchor.instance,
  content = '{"toolResult":{"content":[{"type":"text","text":"default"}]}}',
  tags,
} = {}) {
  return {
    id: id ?? "state-id",
    pubkey,
    created_at: createdAt ?? 101,
    kind: KIND_MCP_APP_STATE,
    tags: tags ?? [["d", instance]],
    content,
  };
}

function liveHarness() {
  let callback;
  const filters = [];
  let unsubscribeCalls = 0;
  return {
    relay: {
      async subscribeLive(filter, onEvent) {
        filters.push(filter);
        callback = onEvent;
        return () => {
          unsubscribeCalls += 1;
        };
      },
    },
    emit(event) {
      callback?.(event);
    },
    filters,
    get unsubscribeCalls() {
      return unsubscribeCalls;
    },
  };
}

test("MCP App state subscription binds its filter to the visible anchor", async () => {
  const harness = liveHarness();
  const dispose = subscribeMcpAppLiveState(anchor, () => {}, {
    relay: harness.relay,
    fetchBlob: async () => new Uint8Array(),
  });
  await tick();

  assert.deepEqual(harness.filters, [
    {
      kinds: [KIND_MCP_APP_STATE],
      authors: [anchor.pubkey],
      "#d": [anchor.instance],
      limit: 1,
    },
  ]);
  dispose();
  assert.equal(harness.unsubscribeCalls, 1);
});

test("MCP App state rejects foreign signers and instance mismatches after parsing", async () => {
  const harness = liveHarness();
  const results = [];
  const dispose = subscribeMcpAppLiveState(
    anchor,
    (result) => results.push(result),
    {
      relay: harness.relay,
      fetchBlob: async () => new Uint8Array(),
    },
  );
  await tick();

  harness.emit(state({ id: "foreign", pubkey: "other", createdAt: 200 }));
  harness.emit(
    state({ id: "wrong-instance", instance: "other", createdAt: 200 }),
  );
  await tick();

  assert.deepEqual(results, []);
  dispose();
});

test("MCP App state keeps only the latest relay winner and preserves a result for states without toolResult", async () => {
  const harness = liveHarness();
  const results = [];
  const dispose = subscribeMcpAppLiveState(
    anchor,
    (result) => results.push(result),
    {
      relay: harness.relay,
      fetchBlob: async () => new Uint8Array(),
    },
  );
  await tick();

  const result = (text) =>
    JSON.stringify({ toolResult: { content: [{ type: "text", text }] } });
  harness.emit(
    state({ id: "newer", createdAt: 101, content: result("newer") }),
  );
  await tick();
  harness.emit(
    state({ id: "newer", createdAt: 101, content: result("duplicate") }),
  );
  harness.emit(
    state({ id: "older", createdAt: 100, content: result("older") }),
  );
  await tick();
  // At equal created_at, the lexicographically lower ID is the relay winner.
  harness.emit(state({ id: "z", createdAt: 102, content: result("z") }));
  await tick();
  harness.emit(state({ id: "a", createdAt: 102, content: result("a") }));
  await tick();
  harness.emit(
    state({
      id: "no-result",
      createdAt: 103,
      content: '{"notifications":["updated"]}',
    }),
  );
  await tick();
  // This older result cannot resurrect after a valid no-result state advanced
  // the latest marker.
  harness.emit(
    state({ id: "too-old", createdAt: 102, content: result("old") }),
  );
  await tick();

  assert.deepEqual(results, [
    { content: [{ type: "text", text: "newer" }] },
    { content: [{ type: "text", text: "z" }] },
    { content: [{ type: "text", text: "a" }] },
  ]);
  dispose();
});

test("MCP App state preserves an explicit JSON null toolResult", async () => {
  const harness = liveHarness();
  const results = [];
  const dispose = subscribeMcpAppLiveState(
    anchor,
    (result) => results.push(result),
    {
      relay: harness.relay,
      fetchBlob: async () => new Uint8Array(),
    },
  );
  await tick();

  harness.emit(
    state({
      id: "null-result",
      createdAt: 101,
      content: '{"toolResult":null}',
    }),
  );
  await tick();

  assert.deepEqual(results, [null]);
  dispose();
});

test("MCP App state resolves a blob through the integrity fetch seam before applying it", async () => {
  const harness = liveHarness();
  const results = [];
  const dispose = subscribeMcpAppLiveState(
    anchor,
    (result) => results.push(result),
    {
      relay: harness.relay,
      fetchBlob: async ({ url, expectedSha256 }) => {
        assert.equal(url, "https://relay.example.test/media/state.json");
        assert.equal(expectedSha256, "a".repeat(64));
        return new TextEncoder().encode(
          '{"toolResult":{"content":[{"type":"text","text":"blob"}]}}',
        );
      },
    },
  );
  await tick();

  harness.emit(
    state({
      id: "blob-state",
      createdAt: 101,
      content: "",
      tags: [
        ["d", anchor.instance],
        [
          "blob",
          "https://relay.example.test/media/state.json",
          "a".repeat(64),
          "application/json",
          "result",
        ],
      ],
    }),
  );
  await tick();

  assert.deepEqual(results, [{ content: [{ type: "text", text: "blob" }] }]);
  dispose();
});

test("MCP App state disposes a late async subscription after early unmount", async () => {
  let resolveSubscription;
  let unsubscribeCalls = 0;
  const relay = {
    subscribeLive() {
      return new Promise((resolve) => {
        resolveSubscription = resolve;
      });
    },
  };
  const dispose = subscribeMcpAppLiveState(anchor, () => {}, {
    relay,
    fetchBlob: async () => new Uint8Array(),
  });

  dispose();
  resolveSubscription(() => {
    unsubscribeCalls += 1;
  });
  await tick();

  assert.equal(unsubscribeCalls, 1);
});
