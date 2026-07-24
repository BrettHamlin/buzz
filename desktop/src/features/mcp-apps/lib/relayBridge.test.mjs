import assert from "node:assert/strict";
import test, { mock } from "node:test";

import {
  DEFAULT_MCP_APP_ACTION_TIMEOUT_MS,
  McpAppActionCommunityResetError,
  McpAppActionTimeoutError,
  publishMcpAppAction,
  resetMcpAppRelayBridge,
} from "./relayBridge.ts";
import {
  KIND_MCP_APP_ACTION,
  KIND_MCP_APP_ACTION_RESULT,
} from "@/shared/constants/kinds";

function actionEvent() {
  return {
    id: "action-id",
    pubkey: "requester-pubkey",
    created_at: 100,
    kind: KIND_MCP_APP_ACTION,
    content: "",
    tags: [],
  };
}

function resultEvent(overrides = {}) {
  return {
    id: "result-id",
    pubkey: "anchor-pubkey",
    created_at: 101,
    kind: KIND_MCP_APP_ACTION_RESULT,
    content: '{"content":[{"type":"text","text":"done"}]}',
    tags: [
      ["h", "channel-id"],
      ["e", "action-id"],
      ["instance", "instance-id"],
    ],
    ...overrides,
  };
}

function createBridge() {
  let onEvent = null;
  const unsubscribe = mock.fn();
  const relay = {
    subscribeLive: mock.fn(async (_filter, listener) => {
      onEvent = listener;
      return unsubscribe;
    }),
    publishEvent: mock.fn(async (event) => event),
  };
  const sign = mock.fn(async () => actionEvent());

  return {
    dependencies: { relay, sign },
    emit(event) {
      assert.notEqual(onEvent, null, "subscription should be ready");
      onEvent(event);
    },
    relay,
    sign,
    unsubscribe,
  };
}

const input = {
  anchor: {
    id: "anchor-id",
    pubkey: "anchor-pubkey",
    channelId: "channel-id",
    instance: "instance-id",
  },
  agentPubkey: "agent-pubkey",
  method: "tools/call",
  params: { name: "weather", arguments: { city: "New York" } },
};

test.afterEach(() => {
  resetMcpAppRelayBridge();
  mock.timers.reset();
});

test("publishes the exact action payload and addressing, then resolves the parsed result", async () => {
  const bridge = createBridge();
  const pending = publishMcpAppAction(input, bridge.dependencies);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(bridge.sign.mock.callCount(), 1);
  assert.deepEqual(bridge.sign.mock.calls[0].arguments[0], {
    kind: KIND_MCP_APP_ACTION,
    content:
      '{"method":"tools/call","params":{"name":"weather","arguments":{"city":"New York"}}}',
    tags: [
      ["h", "channel-id"],
      ["e", "anchor-id"],
      ["p", "agent-pubkey"],
      ["instance", "instance-id"],
    ],
  });
  assert.deepEqual(bridge.relay.subscribeLive.mock.calls[0].arguments[0], {
    kinds: [KIND_MCP_APP_ACTION_RESULT],
    "#e": ["action-id"],
    "#h": ["channel-id"],
    "#instance": ["instance-id"],
    limit: 0,
  });
  assert.equal(bridge.relay.publishEvent.mock.callCount(), 1);

  bridge.emit(resultEvent());
  const result = await pending;
  assert.deepEqual(result.payload, {
    source: "inline",
    value: { content: [{ type: "text", text: "done" }] },
  });
  assert.equal(bridge.unsubscribe.mock.callCount(), 1);
});

test("ignores forged signer results and resolves only once for duplicates", async () => {
  const bridge = createBridge();
  const pending = publishMcpAppAction(input, bridge.dependencies);
  await Promise.resolve();
  await Promise.resolve();

  bridge.emit(resultEvent({ pubkey: "forged-pubkey" }));
  assert.equal(bridge.unsubscribe.mock.callCount(), 0);

  bridge.emit(resultEvent());
  bridge.emit(resultEvent({ id: "replayed-result-id" }));
  await pending;
  assert.equal(bridge.unsubscribe.mock.callCount(), 1);
});

test("default and custom timeouts reject with typed errors and clean up", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });

  const defaultBridge = createBridge();
  const defaultPending = publishMcpAppAction(input, defaultBridge.dependencies);
  await Promise.resolve();
  await Promise.resolve();
  mock.timers.tick(DEFAULT_MCP_APP_ACTION_TIMEOUT_MS);
  await assert.rejects(defaultPending, (error) => {
    assert.ok(error instanceof McpAppActionTimeoutError);
    assert.equal(error.code, "timeout");
    return true;
  });
  assert.equal(defaultBridge.unsubscribe.mock.callCount(), 1);

  const customBridge = createBridge();
  const customPending = publishMcpAppAction(
    { ...input, timeoutMs: 17 },
    customBridge.dependencies,
  );
  await Promise.resolve();
  await Promise.resolve();
  mock.timers.tick(16);
  await Promise.resolve();
  assert.equal(customBridge.unsubscribe.mock.callCount(), 0);
  mock.timers.tick(1);
  await assert.rejects(customPending, McpAppActionTimeoutError);
  assert.equal(customBridge.unsubscribe.mock.callCount(), 1);
});

test("community reset rejects and clears pending actions without publishing after a reset", async () => {
  const bridge = createBridge();
  let releaseSign;
  bridge.sign.mock.mockImplementation(
    () =>
      new Promise((resolve) => {
        releaseSign = () => resolve(actionEvent());
      }),
  );

  const waitingForSign = publishMcpAppAction(input, bridge.dependencies);
  await Promise.resolve();
  resetMcpAppRelayBridge();
  releaseSign();
  await assert.rejects(waitingForSign, McpAppActionCommunityResetError);
  assert.equal(bridge.relay.subscribeLive.mock.callCount(), 0);
  assert.equal(bridge.relay.publishEvent.mock.callCount(), 0);

  const pendingBridge = createBridge();
  const pending = publishMcpAppAction(input, pendingBridge.dependencies);
  await Promise.resolve();
  await Promise.resolve();
  resetMcpAppRelayBridge();
  await assert.rejects(pending, McpAppActionCommunityResetError);
  assert.equal(pendingBridge.unsubscribe.mock.callCount(), 1);
});
