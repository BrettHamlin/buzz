import assert from "node:assert/strict";
import test from "node:test";

import { act } from "react";
import React from "react";
import { createRoot } from "react-dom/client";

import { McpAppFrameRenderer } from "./McpAppFrame.tsx";

function installDomShim() {
  class MinimalEventTarget {
    listeners = new Map();

    addEventListener(type, listener) {
      const listeners = this.listeners.get(type) ?? [];
      listeners.push(listener);
      this.listeners.set(type, listeners);
    }

    removeEventListener(type, listener) {
      this.listeners.set(
        type,
        (this.listeners.get(type) ?? []).filter((entry) => entry !== listener),
      );
    }
  }

  class MinimalNode extends MinimalEventTarget {
    constructor(tagName, nodeType = 1, nodeValue = null) {
      super();
      this.tagName = tagName;
      this.nodeType = nodeType;
      this.nodeValue = nodeValue;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.style = {};
      this.attributes = new Map();
      this.namespaceURI = "http://www.w3.org/1999/xhtml";
    }

    get ownerDocument() {
      return globalThis.document;
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    get lastChild() {
      return this.children.at(-1) ?? null;
    }

    get nextSibling() {
      return null;
    }

    get textContent() {
      return this.nodeType === 3
        ? this.nodeValue
        : this.children.map((child) => child.textContent).join("");
    }

    set textContent(value) {
      this.children.length = 0;
      if (value) this.appendChild(new MinimalNode("#text", 3, String(value)));
    }

    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    }

    insertBefore(child, before) {
      if (!before) return this.appendChild(child);
      const index = this.children.indexOf(before);
      if (index < 0) return this.appendChild(child);
      this.children.splice(index, 0, child);
      child.parentNode = this;
      return child;
    }

    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }

    removeAttribute(name) {
      this.attributes.delete(name);
    }

    contains(node) {
      return (
        this === node || this.children.some((child) => child.contains(node))
      );
    }
  }

  class MinimalDocument extends MinimalEventTarget {
    nodeType = 9;
    documentElement = new MinimalNode("HTML");

    createElement(tagName) {
      return new MinimalNode(tagName.toUpperCase());
    }

    createTextNode(value) {
      return new MinimalNode("#text", 3, value);
    }

    createComment(value) {
      return new MinimalNode("#comment", 8, value);
    }

    get activeElement() {
      return null;
    }
  }

  globalThis.document = new MinimalDocument();
  globalThis.window = globalThis;
  globalThis.HTMLElement = MinimalNode;
  globalThis.HTMLIFrameElement = MinimalNode;
  globalThis.MutationObserver = class {
    disconnect() {}
    observe() {}
    takeRecords() {
      return [];
    }
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
}

installDomShim();

const VERIFIED_D2_HTML = '<main data-verified="d2">forecast</main>';
const anchor = (id = "anchor-1") => ({
  id,
  pubkey: "agent-pubkey",
  createdAt: 1,
  channelId: "channel-id",
  instance: "instance-id",
  tool: "weather",
  blob: {
    url: "https://relay.example.test/media/weather.html",
    sha256: "a".repeat(64),
    mime: "text/html",
  },
  app: {
    toolInput: { city: "New York" },
    toolResult: { temperature: 72 },
  },
  fallback: "MCP App unavailable.",
});

async function mount({
  anchorValue = anchor(),
  interactionDependencies,
  isDark = false,
  renderer,
}) {
  const container = document.createElement("div");
  const root = createRoot(container);

  const render = async (next = {}) => {
    await act(async () => {
      root.render(
        React.createElement(McpAppFrameRenderer, {
          anchor: anchorValue,
          html: VERIFIED_D2_HTML,
          interactionDependencies,
          isDark,
          relayUrl: "wss://relay.example.test/community",
          renderer,
          ...next,
        }),
      );
    });
  };

  await render();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return {
    container,
    render,
    unmount: async () => {
      await act(async () => root.unmount());
    },
  };
}

test("mounts verified D2 HTML with parsed D1 payload and both host themes", async () => {
  const captures = [];

  function CapturingRenderer(props) {
    captures.push(props);
    return React.createElement("div", null, "fixture widget");
  }

  const light = await mount({ renderer: CapturingRenderer });
  const dark = await mount({ isDark: true, renderer: CapturingRenderer });

  assert.equal(captures.length, 2);
  for (const [index, theme] of ["light", "dark"].entries()) {
    const props = captures[index];
    assert.equal(props.html, VERIFIED_D2_HTML);
    assert.equal(props.hostContext.theme, theme);
    assert.deepEqual(props.toolInput, { city: "New York" });
    assert.deepEqual(props.toolResult, { temperature: 72 });
    assert.equal(props.toolName, "weather");
    assert.equal(
      props.sandbox.url.href,
      "https://relay.example.test/app-sandbox/",
    );
    assert.deepEqual(props.sandbox.csp, {
      connectDomains: ["https://relay.example.test"],
    });
  }

  let pendingLink;
  await act(async () => {
    pendingLink = captures[0].onOpenLink({
      url: "https://hostile.example.test/secret",
    });
    await Promise.resolve();
  });
  assert.match(light.container.textContent, /Open external link/);
  assert.match(light.container.textContent, /hostile\.example\.test\/secret/);

  await light.unmount();
  await pendingLink;
  await dark.unmount();
});

test("forwards an explicit live null result instead of falling back to the anchor", async () => {
  const captures = [];
  function CapturingRenderer(props) {
    captures.push(props);
    return React.createElement("div", null, "fixture widget");
  }

  const mounted = await mount({ renderer: CapturingRenderer });
  await mounted.render({ liveResult: null });

  assert.deepEqual(captures.at(-1).toolResult, null);
  await mounted.unmount();
});

test("contains renderer throws and resets for a replacement anchor", async (t) => {
  t.mock.method(console, "error", () => {});
  const captures = [];

  function ThrowingRenderer() {
    throw new Error("fixture renderer failure");
  }

  function CapturingRenderer(props) {
    captures.push(props);
    return React.createElement("div", null, "recovered widget");
  }

  const mounted = await mount({ renderer: ThrowingRenderer });
  assert.match(mounted.container.textContent, /MCP App unavailable/);

  await mounted.render({
    anchor: anchor("anchor-2"),
    renderer: CapturingRenderer,
  });
  assert.equal(captures.length, 1);
  assert.match(mounted.container.textContent, /recovered widget/);

  await mounted.unmount();
});

test("wires renderer tool/resource handlers through the D6 seam and cache", async () => {
  const captures = [];
  const published = [];
  let resolveAction;
  function CapturingRenderer(props) {
    captures.push(props);
    return React.createElement("div", null, "interactive widget");
  }

  const mounted = await mount({
    renderer: CapturingRenderer,
    interactionDependencies: {
      publishAction: (input) => {
        published.push(input);
        return new Promise((resolve) => {
          resolveAction = resolve;
        });
      },
    },
  });
  const props = captures.at(-1);
  let toolResponse;
  await act(async () => {
    toolResponse = props.onCallTool({
      name: "weather",
      arguments: { city: "New York" },
    });
    await Promise.resolve();
  });
  assert.deepEqual(published[0], {
    anchor: anchor(),
    agentPubkey: "agent-pubkey",
    method: "tools/call",
    params: { name: "weather", arguments: { city: "New York" } },
    timeoutMs: undefined,
  });
  assert.match(mounted.container.textContent, /Waiting for the agent/);

  resolveAction({
    id: "result-id",
    pubkey: "agent-pubkey",
    createdAt: 2,
    channelId: "channel-id",
    actionId: "action-id",
    instance: "instance-id",
    payload: {
      source: "inline",
      value: { content: [{ type: "text", text: "done" }] },
    },
  });
  await act(async () => {
    assert.deepEqual(await toolResponse, {
      content: [{ type: "text", text: "done" }],
    });
  });

  assert.deepEqual(
    await props.onReadResource({
      uri: "https://relay.example.test/media/weather.html",
    }),
    {
      contents: [
        {
          uri: "https://relay.example.test/media/weather.html",
          mimeType: "text/html",
          text: VERIFIED_D2_HTML,
        },
      ],
    },
  );
  assert.equal(published.length, 1, "anchor resource must not republish/fetch");
  await mounted.unmount();
});

test("contains AppRenderer onError failures and rejects non-relay sandboxes", async (t) => {
  t.mock.method(console, "error", () => {});
  function ErroringRenderer({ onError }) {
    React.useEffect(
      () => onError(new Error("fixture bridge failure")),
      [onError],
    );
    return React.createElement("div", null, "widget before error");
  }

  let renders = 0;
  function CapturingRenderer() {
    renders += 1;
    return React.createElement("div", null, "must not render");
  }

  const erroring = await mount({ renderer: ErroringRenderer });
  assert.match(erroring.container.textContent, /MCP App unavailable/);
  await erroring.unmount();

  const invalidRelay = await mount({ renderer: CapturingRenderer });
  await invalidRelay.render({ relayUrl: "https://not-a-relay.example.test" });
  assert.match(invalidRelay.container.textContent, /MCP App unavailable/);
  assert.equal(renders, 1);
  await invalidRelay.unmount();
});
