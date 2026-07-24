import assert from "node:assert/strict";
import test, { mock } from "node:test";

import {
  DEFAULT_MCP_APP_ACTION_TIMEOUT_MS,
  McpAppActionCollisionError,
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

async function flushActions() {
  await Promise.resolve();
  await Promise.resolve();
}

test.afterEach(() => {
  resetMcpAppRelayBridge();
  mock.timers.reset();
});

test("publishes the exact action payload and addressing, then resolves the parsed result", async () => {
  const bridge = createBridge();
  const pending = publishMcpAppAction(input, bridge.dependencies);
  await flushActions();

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

test("subscribes before publishing", async () => {
  const order = [];
  let listener = null;
  const dependencies = {
    sign: async () => {
      order.push("sign");
      return actionEvent();
    },
    relay: {
      subscribeLive: async (_filter, onEvent) => {
        order.push("subscribe");
        listener = onEvent;
        return () => order.push("unsubscribe");
      },
      publishEvent: async (event) => {
        order.push("publish");
        return event;
      },
    },
  };

  const pending = publishMcpAppAction(input, dependencies);
  await flushActions();
  assert.deepEqual(order, ["sign", "subscribe", "publish"]);
  listener(resultEvent());
  await pending;
  assert.deepEqual(order, ["sign", "subscribe", "publish", "unsubscribe"]);
});

test("ignores forged signer, channel, and instance results and resolves once", async () => {
  const bridge = createBridge();
  const pending = publishMcpAppAction(input, bridge.dependencies);
  await flushActions();

  bridge.emit(resultEvent({ pubkey: "forged-pubkey" }));
  bridge.emit(
    resultEvent({
      tags: [
        ["h", "forged-channel-id"],
        ["e", "action-id"],
        ["instance", "instance-id"],
      ],
    }),
  );
  bridge.emit(
    resultEvent({
      tags: [
        ["h", "channel-id"],
        ["e", "action-id"],
        ["instance", "forged-instance-id"],
      ],
    }),
  );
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
  await flushActions();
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
  await flushActions();
  mock.timers.tick(16);
  await Promise.resolve();
  assert.equal(customBridge.unsubscribe.mock.callCount(), 0);
  mock.timers.tick(1);
  await assert.rejects(customPending, McpAppActionTimeoutError);
  assert.equal(customBridge.unsubscribe.mock.callCount(), 1);
});

test("rejects invalid action timeouts before signing", async () => {
  const bridge = createBridge();
  await assert.rejects(
    publishMcpAppAction({ ...input, timeoutMs: 0 }, bridge.dependencies),
    RangeError,
  );
  assert.equal(bridge.sign.mock.callCount(), 0);
  assert.equal(bridge.relay.subscribeLive.mock.callCount(), 0);
  assert.equal(bridge.relay.publishEvent.mock.callCount(), 0);
});

test("rejects a duplicate action ID without replacing the first pending action", async () => {
  const bridge = createBridge();
  const first = publishMcpAppAction(input, bridge.dependencies);
  await flushActions();

  const second = publishMcpAppAction(input, bridge.dependencies);
  await assert.rejects(second, (error) => {
    assert.ok(error instanceof McpAppActionCollisionError);
    assert.equal(error.code, "action_id_collision");
    return true;
  });
  assert.equal(bridge.relay.subscribeLive.mock.callCount(), 1);
  assert.equal(bridge.relay.publishEvent.mock.callCount(), 1);
  assert.equal(bridge.unsubscribe.mock.callCount(), 0);

  bridge.emit(resultEvent());
  await first;
  assert.equal(bridge.unsubscribe.mock.callCount(), 1);
});

test("cleans up after subscribe and publish failures", async () => {
  const subscribeBridge = createBridge();
  const subscribeFailure = new Error("subscribe failed");
  subscribeBridge.relay.subscribeLive.mock.mockImplementationOnce(async () => {
    throw subscribeFailure;
  });
  await assert.rejects(
    publishMcpAppAction(input, subscribeBridge.dependencies),
    subscribeFailure,
  );
  assert.equal(subscribeBridge.unsubscribe.mock.callCount(), 0);
  assert.equal(subscribeBridge.relay.publishEvent.mock.callCount(), 0);

  const afterSubscribeFailure = publishMcpAppAction(
    input,
    subscribeBridge.dependencies,
  );
  await flushActions();
  subscribeBridge.emit(resultEvent());
  await afterSubscribeFailure;
  assert.equal(subscribeBridge.unsubscribe.mock.callCount(), 1);

  const publishBridge = createBridge();
  const publishFailure = new Error("publish failed");
  publishBridge.relay.publishEvent.mock.mockImplementationOnce(async () => {
    throw publishFailure;
  });
  await assert.rejects(
    publishMcpAppAction(input, publishBridge.dependencies),
    publishFailure,
  );
  assert.equal(publishBridge.unsubscribe.mock.callCount(), 1);

  const afterPublishFailure = publishMcpAppAction(
    input,
    publishBridge.dependencies,
  );
  await flushActions();
  publishBridge.emit(resultEvent());
  await afterPublishFailure;
  assert.equal(publishBridge.unsubscribe.mock.callCount(), 2);
});

test("community reset rejects actions during signing, subscribing, and publishing", async () => {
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

  const subscribeBridge = createBridge();
  let releaseSubscribe;
  subscribeBridge.relay.subscribeLive.mock.mockImplementation(
    () =>
      new Promise((resolve) => {
        releaseSubscribe = () => resolve(subscribeBridge.unsubscribe);
      }),
  );
  const waitingForSubscribe = publishMcpAppAction(
    input,
    subscribeBridge.dependencies,
  );
  await flushActions();
  resetMcpAppRelayBridge();
  await assert.rejects(waitingForSubscribe, McpAppActionCommunityResetError);
  releaseSubscribe();
  await flushActions();
  assert.equal(subscribeBridge.unsubscribe.mock.callCount(), 1);
  assert.equal(subscribeBridge.relay.publishEvent.mock.callCount(), 0);

  const publishBridge = createBridge();
  let releasePublish;
  publishBridge.relay.publishEvent.mock.mockImplementation(
    () =>
      new Promise((resolve) => {
        releasePublish = () => resolve(actionEvent());
      }),
  );
  const waitingForPublish = publishMcpAppAction(
    input,
    publishBridge.dependencies,
  );
  await flushActions();
  assert.equal(publishBridge.relay.publishEvent.mock.callCount(), 1);
  resetMcpAppRelayBridge();
  await assert.rejects(waitingForPublish, McpAppActionCommunityResetError);
  assert.equal(publishBridge.unsubscribe.mock.callCount(), 1);
  releasePublish();
  await flushActions();
  assert.equal(publishBridge.unsubscribe.mock.callCount(), 1);
});
