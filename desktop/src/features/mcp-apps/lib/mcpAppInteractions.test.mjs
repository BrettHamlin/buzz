import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  McpAppActionInteractionController,
  McpAppActionAbortedError,
  McpAppLinkConfirmationGate,
  actionResultValue,
  anchorResourceResult,
} from "./mcpAppInteractions.ts";
import { McpAppActionTimeoutError } from "./relayBridge.ts";

const anchor = {
  id: "anchor-id",
  pubkey: "agent-pubkey",
  createdAt: 1,
  channelId: "channel-id",
  instance: "instance-id",
  tool: "weather",
  blob: {
    url: "https://relay.example/media/weather.html",
    sha256: "a".repeat(64),
    mime: "text/html",
  },
  app: { resourceUri: "ui://weather/widget.html" },
  fallback: "unavailable",
};

const actionInput = {
  anchor,
  agentPubkey: anchor.pubkey,
  method: "tools/call",
  params: { name: "weather", arguments: { city: "New York" } },
};

function result(value = { content: [{ type: "text", text: "done" }] }) {
  return {
    id: "result-id",
    pubkey: anchor.pubkey,
    createdAt: 2,
    channelId: anchor.channelId,
    actionId: "action-id",
    instance: anchor.instance,
    payload: { source: "inline", value },
  };
}

test("interaction loop publishes tools/call, exposes pending, and delivers 43101 payload", async () => {
  const statuses = [];
  let resolveAction;
  const published = [];
  const controller = new McpAppActionInteractionController(
    (input) => {
      published.push(input);
      return new Promise((resolve) => {
        resolveAction = resolve;
      });
    },
    (status) => statuses.push(status),
  );

  const pending = controller.start(actionInput);
  assert.deepEqual(published, [actionInput]);
  assert.equal(statuses.at(-1).kind, "pending");

  resolveAction(result());
  assert.deepEqual(await actionResultValue(await pending), {
    content: [{ type: "text", text: "done" }],
  });
  assert.equal(statuses.at(-1).kind, "idle");
});

test("timeout holds the original widget request until retry republishes and resolves", async () => {
  const statuses = [];
  const published = [];
  let attempt = 0;
  const controller = new McpAppActionInteractionController(
    async (input) => {
      published.push(input);
      attempt += 1;
      if (attempt === 1) throw new McpAppActionTimeoutError("first", 1);
      return result({ retried: true });
    },
    (status) => statuses.push(status),
  );

  const pending = controller.start(actionInput);
  await Promise.resolve();
  assert.equal(statuses.at(-1).kind, "timeout");
  assert.equal(controller.retry(), true);
  assert.deepEqual(await actionResultValue(await pending), { retried: true });
  assert.equal(published.length, 2, "retry republishes a new D6 action");
  assert.equal(statuses.at(-1).kind, "idle");
});

test("non-timeout bridge failures stay visible and cannot bypass the retry gate", async () => {
  const statuses = [];
  const controller = new McpAppActionInteractionController(
    async () => {
      throw new Error("action_id_collision");
    },
    (status) => statuses.push(status),
  );

  await assert.rejects(controller.start(actionInput), /action_id_collision/);
  assert.equal(statuses.at(-1).kind, "error");
  assert.equal(controller.retry(), false);
});

test("replacing an anchor cancels an old pending action and disables its retry", async () => {
  const statuses = [];
  let resolveAction;
  const controller = new McpAppActionInteractionController(
    () =>
      new Promise((resolve) => {
        resolveAction = resolve;
      }),
    (status) => statuses.push(status),
  );

  const oldAction = controller.start(actionInput);
  controller.cancel();
  await assert.rejects(oldAction, McpAppActionAbortedError);
  resolveAction(result({ stale: true }));
  await Promise.resolve();
  assert.equal(statuses.at(-1).kind, "pending");
  assert.equal(controller.retry(), false);
});

test("anchor resource reuses already verified HTML without another blob fetch", () => {
  const html = "<main>already verified</main>";
  assert.deepEqual(
    anchorResourceResult(anchor, html, { uri: anchor.app.resourceUri }),
    {
      contents: [
        { uri: anchor.app.resourceUri, mimeType: "text/html", text: html },
      ],
    },
  );
  assert.equal(anchorResourceResult(anchor, html, { uri: "ui://other" }), null);
});

test("result blobs are verified before their JSON becomes a renderer response", async () => {
  const bytes = new TextEncoder().encode('{"resource":"verified"}');
  const digest = createHash("sha256").update(bytes).digest("hex");
  const blobResult = {
    ...result(),
    payload: {
      source: "blob",
      blob: {
        url: "https://relay.example/media/result.json",
        sha256: digest,
        mime: "application/json",
      },
    },
  };
  let fetches = 0;
  assert.deepEqual(
    await actionResultValue(blobResult, async (reference) => {
      fetches += 1;
      assert.equal(reference.expectedSha256, digest);
      return bytes;
    }),
    { resource: "verified" },
  );
  assert.equal(fetches, 1);
});

test("each link is confirmed before opening, and cancellation prevents navigation", async () => {
  const opened = [];
  const visible = [];
  const gate = new McpAppLinkConfirmationGate(
    async (url) => opened.push(url),
    (request) => visible.push(request?.url ?? null),
  );

  const canceled = gate.request("https://cancel.example.test/path");
  assert.deepEqual(visible, ["https://cancel.example.test/path"]);
  gate.cancel();
  await canceled;
  assert.deepEqual(opened, []);

  const confirmed = gate.request("https://confirm.example.test/path");
  assert.deepEqual(opened, []);
  await gate.confirm();
  await confirmed;
  assert.deepEqual(opened, ["https://confirm.example.test/path"]);
});

test("a repeated confirm cannot orphan the next queued link", async () => {
  const opened = [];
  const visible = [];
  let releaseFirstOpen;
  const gate = new McpAppLinkConfirmationGate(
    async (url) => {
      opened.push(url);
      if (url === "https://first.example.test/path") {
        await new Promise((resolve) => {
          releaseFirstOpen = resolve;
        });
      }
    },
    (request) => visible.push(request?.url ?? null),
  );

  const first = gate.request("https://first.example.test/path");
  const second = gate.request("https://second.example.test/path");
  const firstConfirm = gate.confirm();
  await gate.confirm();
  assert.deepEqual(opened, ["https://first.example.test/path"]);

  releaseFirstOpen();
  await firstConfirm;
  await first;
  assert.deepEqual(visible, [
    "https://first.example.test/path",
    "https://second.example.test/path",
  ]);

  await gate.confirm();
  await second;
  assert.deepEqual(opened, [
    "https://first.example.test/path",
    "https://second.example.test/path",
  ]);
  assert.equal(visible.at(-1), null);
});
