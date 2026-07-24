import { expect, test } from "@playwright/test";

import { waitForAnimations } from "../helpers/animations";
import { installMockBridge, TEST_IDENTITIES } from "../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../helpers/features";

const CHANNEL = "general";
const MCP_APP_KIND = 40009;
const MCP_APP_STATE_KIND = 30178;
const MCP_APP_ACTION_KIND = 43100;
const MCP_APP_ACTION_RESULT_KIND = 43101;
const WIDGET_URL = "https://relay.example.test/media/widgets/verified.html";
const PROXIED_WIDGET_URL = "http://127.0.0.1:54321/media/widgets/verified.html";
const SANDBOX_PROXY_GLOB = "http://localhost:3000/app-sandbox/**";
const VERIFIED_WIDGET_HTML =
  "<!doctype html><html><body><main>Verified MCP weather widget</main></body></html>";
const VERIFIED_WIDGET_SHA256 =
  "3c26c7288c618eed9977851094d05d3087ba796bbee9365846d8357e81ca965f";
const LIVE_STATE_WIDGET_HTML = `<!doctype html><html><body>
<output id="live-result"></output>
<script>
  parent.postMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "ui/initialize",
    params: {
      protocolVersion: "2025-03-26",
      appInfo: { name: "live-state-fixture", version: "1.0.0" },
      appCapabilities: {}
    }
  }, "*");
  addEventListener("message", (event) => {
    if (event.data?.id === 1) {
      document.body.dataset.initialized = "true";
      parent.postMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
        params: {}
      }, "*");
    }
    if (event.data?.method === "ui/notifications/tool-result") {
      document.querySelector("#live-result").textContent = event.data.params.content[0].text;
    }
  });
</script>
</body></html>`;
const LIVE_STATE_WIDGET_SHA256 =
  "8c41999f8af1dbd6c234ee7541a46b49a005cfc92a37d8711464ca5b0824ed03";
const SHOTS = "test-results/mcp-apps-smoke";
const COMMUNITY_A = {
  id: "mcp-state-community-a",
  name: "MCP state Alpha",
  relayUrl: "ws://localhost:3000",
  addedAt: "2026-01-01T00:00:00.000Z",
};
const COMMUNITY_B = {
  id: "mcp-state-community-b",
  name: "MCP state Bravo",
  relayUrl: "ws://localhost:3001",
  addedAt: "2026-01-02T00:00:00.000Z",
};

const INTERACTIVE_WIDGET_HTML = `<!doctype html>
<html><body>
  <button id="call-tool" type="button">Call weather</button>
  <button id="read-resource" type="button">Read anchor resource</button>
  <button id="open-link" type="button">Open docs</button>
  <output id="tool-result"></output>
  <output id="tool-error"></output>
  <output id="tool-response"></output>
  <output id="resource-result"></output>
  <script>
    let nextId = 1;
    const pending = new Map();
    function request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
      });
    }
    addEventListener("message", (event) => {
      const request = pending.get(event.data?.id);
      if (!request) return;
      pending.delete(event.data.id);
      document.querySelector("#tool-response").textContent = JSON.stringify(event.data);
      if (event.data.error) request.reject(new Error(event.data.error.message));
      else request.resolve(event.data.result);
    });
    document.querySelector("#call-tool").onclick = async () => {
      try {
        const result = await request("tools/call", {
          name: "weather",
          arguments: { city: "New York" },
        });
        document.querySelector("#tool-result").textContent = result.content[0].text;
      } catch (error) {
        document.querySelector("#tool-error").textContent = error.message;
      }
    };
    document.querySelector("#read-resource").onclick = async () => {
      const result = await request("resources/read", { uri: "${WIDGET_URL}" });
      document.querySelector("#resource-result").textContent = result.contents[0].text;
    };
    document.querySelector("#open-link").onclick = () =>
      request("ui/open-link", { url: "https://docs.example.test/mcp-app" });
  </script>
</body></html>`;
const INTERACTIVE_WIDGET_SHA256 =
  "8c569a16e721f37f6e24076e7d84fc5f858f708fc06cbf7abeee31663f454351";

const SANDBOX_PROXY_HTML = `<!doctype html>
<html><body><script>
  parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} }, "*");
  window.addEventListener("message", (event) => {
    if (event.data?.method === "ui/notifications/sandbox-resource-ready") {
      document.open();
      document.write(event.data.params.html);
      document.close();
    }
  });
</script></body></html>`;

type MockWindow = Window & {
  __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: {
    channelName: string;
    content: string;
    extraTags?: string[][];
    kind: number;
    pubkey: string;
    createdAt?: number;
    id?: string;
  }) => { id: string };
  __BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__?: (input: {
    channelName: string;
    kind?: number;
  }) => boolean;
  __MCP_APP_ACTIONS__?: Array<{ id: string }>;
  __MCP_APP_OPEN_URL_COMMANDS__?: string[];
  __MCP_APP_STATE_SUBSCRIPTION_COUNT__?: () => number;
  __TAURI_INTERNALS__?: {
    invoke: (
      command: string,
      payload?: { kind?: number },
      options?: unknown,
    ) => Promise<unknown>;
  };
};

async function seedMcpAppsFeature(
  page: import("@playwright/test").Page,
  enabled: boolean,
) {
  // This must be registered before installMockBridge: its init script starts
  // the app, and React reads the feature override on mount.
  await page.addInitScript(
    ({ enabled: featureEnabled, key }) => {
      window.localStorage.setItem(
        key,
        JSON.stringify({ mcpApps: featureEnabled }),
      );
    },
    { enabled, key: FEATURE_OVERRIDES_STORAGE_KEY },
  );
}

async function installSandboxProxy(
  page: import("@playwright/test").Page,
  failure = false,
) {
  await page.route(SANDBOX_PROXY_GLOB, async (route) => {
    if (failure) {
      await route.abort("failed");
      return;
    }

    await route.fulfill({
      body: SANDBOX_PROXY_HTML,
      contentType: "text/html",
    });
  });
}

async function seedCommunities(
  page: import("@playwright/test").Page,
  communities: Array<Record<string, unknown>>,
  activeId: string,
) {
  await page.addInitScript(
    ({ active, list }) => {
      window.localStorage.setItem("buzz-communities", JSON.stringify(list));
      window.localStorage.setItem("buzz-active-community-id", active);
    },
    { active: activeId, list: communities },
  );
}

async function installMcpAppsScenario(
  page: import("@playwright/test").Page,
  {
    featureEnabled,
    rendererFailure = false,
    widgetHtml = VERIFIED_WIDGET_HTML,
    timeoutCapMs,
    communities,
  }: {
    featureEnabled: boolean;
    rendererFailure?: boolean;
    timeoutCapMs?: number;
    widgetHtml?: string;
    communities?: Array<Record<string, unknown>>;
  },
) {
  let widgetFetches = 0;
  await seedMcpAppsFeature(page, featureEnabled);
  if (timeoutCapMs !== undefined) {
    await page.addInitScript((capMs) => {
      const nativeSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = ((handler, delay, ...args) =>
        nativeSetTimeout(
          handler,
          delay === 120_000 ? capMs : delay,
          ...args,
        )) as typeof window.setTimeout;
    }, timeoutCapMs);
  }
  await installSandboxProxy(page, rendererFailure);
  await page.route(PROXIED_WIDGET_URL, (route) => {
    widgetFetches += 1;
    return route.fulfill({ body: widgetHtml, contentType: "text/html" });
  });
  await installMockBridge(
    page,
    {
      relayAgents: [
        {
          channelNames: [CHANNEL],
          name: "Fixture MCP agent",
          pubkey: TEST_IDENTITIES.alice.pubkey,
        },
      ],
    },
    // Keep the explicit override above intact while still using the ordinary
    // production mock bridge for identities, subscriptions, and events.
    {
      seedPreviewFeatures: false,
      skipCommunitySeed: communities !== undefined,
    },
  );
  if (communities) {
    await seedCommunities(page, communities, COMMUNITY_A.id);
  }
  await page.goto("/");
  await page.getByTestId(`channel-${CHANNEL}`).click();
  await expect(page.getByTestId("message-timeline")).toBeVisible();
  await waitForMockLiveSubscription(page, CHANNEL, MCP_APP_KIND);
  return { widgetFetches: () => widgetFetches };
}

/**
 * Test-only subscription counter. It observes the mock websocket REQ/CLOSE
 * frames locally instead of changing the shared production E2E bridge.
 */
async function captureMcpAppStateSubscriptionCount(
  page: import("@playwright/test").Page,
) {
  await page.evaluate(
    ({ instance, kind, pubkey }) => {
      const browserWindow = window as MockWindow;
      const internal = browserWindow.__TAURI_INTERNALS__;
      if (!internal) throw new Error("mock Tauri bridge is not installed");

      const active = new Set<string>();
      const invoke = internal.invoke.bind(internal);
      browserWindow.__MCP_APP_STATE_SUBSCRIPTION_COUNT__ = () => active.size;
      internal.invoke = async (command, payload, options) => {
        if (command === "plugin:websocket|send") {
          const data = (payload as { message?: { data?: string } } | undefined)
            ?.message?.data;
          if (data) {
            const frame = JSON.parse(data) as [string, string, ...unknown[]];
            const subId = frame[1];
            if (frame[0] === "REQ") {
              const filter = frame[2] as
                | {
                    "#d"?: string[];
                    authors?: string[];
                    kinds?: number[];
                  }
                | undefined;
              if (
                filter?.kinds?.includes(kind) &&
                filter.authors?.includes(pubkey) &&
                filter["#d"]?.includes(instance)
              ) {
                active.add(subId);
              }
            } else if (frame[0] === "CLOSE") {
              active.delete(subId);
            }
          }
        } else if (
          command === "plugin:websocket|disconnect" ||
          command === "plugin:websocket|disconnect_all"
        ) {
          active.clear();
        }
        return invoke(command, payload, options);
      };
    },
    {
      instance: "fixture-weather",
      kind: MCP_APP_STATE_KIND,
      pubkey: TEST_IDENTITIES.alice.pubkey,
    },
  );
}

async function mcpAppStateSubscriptionCount(
  page: import("@playwright/test").Page,
) {
  return page.evaluate(
    () => (window as MockWindow).__MCP_APP_STATE_SUBSCRIPTION_COUNT__?.() ?? 0,
  );
}

async function waitForMockLiveSubscription(
  page: import("@playwright/test").Page,
  channelName: string,
  kind: number,
) {
  await expect
    .poll(() =>
      page.evaluate(
        ({ expectedKind, name }) =>
          (window as MockWindow).__BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__?.({
            channelName: name,
            kind: expectedKind,
          }) ?? false,
        { expectedKind: kind, name: channelName },
      ),
    )
    .toBe(true);
}

async function emitMcpAppAnchor(
  page: import("@playwright/test").Page,
  {
    content,
    pubkey,
    widgetSha256 = VERIFIED_WIDGET_SHA256,
  }: { content: string; pubkey: string; widgetSha256?: string },
) {
  const event = await page.evaluate(
    ({ body, channelName, kind, signerPubkey, tags }) =>
      (window as MockWindow).__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelName,
        content: body,
        extraTags: tags,
        kind,
        pubkey: signerPubkey,
      }),
    {
      body: content,
      channelName: CHANNEL,
      kind: MCP_APP_KIND,
      signerPubkey: pubkey,
      tags: [
        ["instance", "fixture-weather"],
        ["tool", "weather"],
        ["blob", WIDGET_URL, widgetSha256, "text/html"],
        ["app", '{"toolInput":{"city":"New York"},"toolResult":{"temp":72}}'],
      ],
    },
  );
  if (!event) throw new Error("mock message emitter is not installed");
  return event;
}

async function emitMcpAppState(
  page: import("@playwright/test").Page,
  {
    content,
    createdAt,
    id,
    instance = "fixture-weather",
    pubkey = TEST_IDENTITIES.alice.pubkey,
  }: {
    content: string;
    createdAt: number;
    id: string;
    instance?: string;
    pubkey?: string;
  },
) {
  const event = await page.evaluate(
    ({
      body,
      channelName,
      eventId,
      eventInstance,
      eventPubkey,
      kind,
      timestamp,
    }) =>
      (window as MockWindow).__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelName,
        content: body,
        createdAt: timestamp,
        extraTags: [["d", eventInstance]],
        id: eventId,
        kind,
        pubkey: eventPubkey,
      }),
    {
      body: content,
      channelName: CHANNEL,
      eventId: id,
      eventInstance: instance,
      eventPubkey: pubkey,
      kind: MCP_APP_STATE_KIND,
      timestamp: createdAt,
    },
  );
  if (!event) throw new Error("mock state emitter is not installed");
  return event;
}

async function captureMcpAppTauriCalls(page: import("@playwright/test").Page) {
  await page.evaluate((actionKind) => {
    const browserWindow = window as MockWindow;
    const internal = browserWindow.__TAURI_INTERNALS__;
    if (!internal) throw new Error("mock Tauri bridge is not installed");

    const invoke = internal.invoke.bind(internal);
    browserWindow.__MCP_APP_ACTIONS__ = [];
    browserWindow.__MCP_APP_OPEN_URL_COMMANDS__ = [];
    internal.invoke = async (command, payload, options) => {
      if (command.includes("open_url")) {
        browserWindow.__MCP_APP_OPEN_URL_COMMANDS__?.push(command);
      }
      const result = await invoke(command, payload, options);
      if (command === "sign_event" && payload?.kind === actionKind) {
        browserWindow.__MCP_APP_ACTIONS__?.push(
          JSON.parse(String(result)) as { id: string },
        );
      }
      return result;
    };
  }, MCP_APP_ACTION_KIND);
}

async function waitForActionId(
  page: import("@playwright/test").Page,
  index: number,
): Promise<string> {
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as MockWindow).__MCP_APP_ACTIONS__?.length ?? 0,
      ),
    )
    .toBeGreaterThan(index);
  const actionId = await page.evaluate(
    (actionIndex) =>
      (window as MockWindow).__MCP_APP_ACTIONS__?.[actionIndex]?.id ?? null,
    index,
  );
  if (!actionId) throw new Error(`MCP App action ${index} was not signed.`);
  return actionId;
}

async function emitMcpAppActionResult(
  page: import("@playwright/test").Page,
  actionId: string,
) {
  await page.evaluate(
    ({ channelName, id, kind, pubkey }) =>
      (window as MockWindow).__BUZZ_E2E_EMIT_MOCK_MESSAGE__?.({
        channelName,
        content: JSON.stringify({
          content: [{ type: "text", text: "72°F" }],
        }),
        extraTags: [
          ["e", id],
          ["instance", "fixture-weather"],
        ],
        kind,
        pubkey,
      }),
    {
      channelName: CHANNEL,
      id: actionId,
      kind: MCP_APP_ACTION_RESULT_KIND,
      pubkey: TEST_IDENTITIES.alice.pubkey,
    },
  );
}

function messageRow(page: import("@playwright/test").Page, messageId: string) {
  return page.locator(
    `[data-testid="message-row"][data-message-id="${messageId}"]`,
  );
}

async function screenshotRow(
  page: import("@playwright/test").Page,
  row: import("@playwright/test").Locator,
  name: string,
) {
  await waitForAnimations(page);
  await row.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function interactiveWidget(row: import("@playwright/test").Locator) {
  const sandbox = row.locator("iframe");
  await expect(sandbox).toBeVisible();
  await expect(
    sandbox.contentFrame().getByRole("button", { name: "Call weather" }),
  ).toBeVisible();
  return sandbox.contentFrame();
}

async function liveStateWidget(row: import("@playwright/test").Locator) {
  const sandbox = row.locator("iframe");
  await expect(sandbox).toBeVisible();
  await expect(sandbox.contentFrame().locator("body")).toHaveAttribute(
    "data-initialized",
    "true",
  );
  await expect(sandbox.contentFrame().locator("#live-result")).toHaveCount(1);
  return sandbox.contentFrame();
}

test.describe("MCP Apps timeline smoke", () => {
  test("renders a verified widget iframe for a known agent when enabled", async ({
    page,
  }) => {
    await installMcpAppsScenario(page, { featureEnabled: true });
    const event = await emitMcpAppAnchor(page, {
      content: "MCP App unavailable.",
      pubkey: TEST_IDENTITIES.alice.pubkey,
    });
    const row = messageRow(page, event.id);

    const frame = row.locator("iframe");
    await expect(frame).toBeVisible();
    await expect(
      frame.contentFrame().getByText("Verified MCP weather widget"),
    ).toBeVisible();
    await expect(row.getByText("MCP App unavailable.")).toHaveCount(0);
    await screenshotRow(page, row, "01-verified-widget");
  });

  test("uses plaintext fallback when the feature is off", async ({ page }) => {
    await installMcpAppsScenario(page, { featureEnabled: false });
    const event = await emitMcpAppAnchor(page, {
      content: "Feature-off MCP fallback fixture.",
      pubkey: TEST_IDENTITIES.alice.pubkey,
    });
    const row = messageRow(page, event.id);

    await expect(
      row.getByText("Feature-off MCP fallback fixture."),
    ).toBeVisible();
    await expect(row.locator("iframe")).toHaveCount(0);
    await screenshotRow(page, row, "02-feature-off-fallback");
  });

  test("uses plaintext fallback for a non-agent signer", async ({ page }) => {
    await installMcpAppsScenario(page, { featureEnabled: true });
    const event = await emitMcpAppAnchor(page, {
      content: "Non-agent signer MCP fallback fixture.",
      pubkey: TEST_IDENTITIES.outsider.pubkey,
    });
    const row = messageRow(page, event.id);

    await expect(
      row.getByText("Non-agent signer MCP fallback fixture."),
    ).toBeVisible();
    await expect(row.locator("iframe")).toHaveCount(0);
    await screenshotRow(page, row, "03-non-agent-fallback");
  });

  test("uses plaintext fallback when the renderer fails", async ({ page }) => {
    await installMcpAppsScenario(page, {
      featureEnabled: true,
      rendererFailure: true,
    });
    const event = await emitMcpAppAnchor(page, {
      content: "MCP App unavailable.",
      pubkey: TEST_IDENTITIES.alice.pubkey,
    });
    const row = messageRow(page, event.id);

    await expect(row.getByRole("status")).toHaveText("MCP App unavailable.", {
      timeout: 12_000,
    });
    await expect(row.locator("iframe")).toHaveCount(0);
    await screenshotRow(page, row, "04-renderer-failure-fallback");
  });

  test("does not subscribe to live state when widget verification falls back", async ({
    page,
  }) => {
    await installMcpAppsScenario(page, { featureEnabled: true });
    await captureMcpAppStateSubscriptionCount(page);
    const event = await emitMcpAppAnchor(page, {
      content: "Verification-failure MCP fallback fixture.",
      pubkey: TEST_IDENTITIES.alice.pubkey,
      widgetSha256: "0".repeat(64),
    });
    const row = messageRow(page, event.id);

    await expect(
      row.getByText("Verification-failure MCP fallback fixture."),
    ).toBeVisible();
    await expect(row.locator("iframe")).toHaveCount(0);
    await expect.poll(() => mcpAppStateSubscriptionCount(page)).toBe(0);
  });

  test("delivers latest 30178 state to the mounted guest and disposes on row navigation", async ({
    page,
  }) => {
    await installMcpAppsScenario(page, {
      featureEnabled: true,
      widgetHtml: LIVE_STATE_WIDGET_HTML,
    });
    await captureMcpAppStateSubscriptionCount(page);
    const anchorEvent = await emitMcpAppAnchor(page, {
      content: "MCP App unavailable.",
      pubkey: TEST_IDENTITIES.alice.pubkey,
      widgetSha256: LIVE_STATE_WIDGET_SHA256,
    });
    const row = messageRow(page, anchorEvent.id);
    const widget = await liveStateWidget(row);

    await expect.poll(() => mcpAppStateSubscriptionCount(page)).toBe(1);
    await emitMcpAppState(page, {
      content: '{"toolResult":{"content":[{"type":"text","text":"74°F"}]}}',
      createdAt: Math.floor(Date.now() / 1_000) + 1,
      id: "state-newer",
    });
    await expect(widget.locator("#live-result")).toHaveText("74°F");

    // The relay mock deliberately delivers out-of-filter events too; the
    // widget must independently reject a different signer with the same d.
    await emitMcpAppState(page, {
      content: '{"toolResult":{"content":[{"type":"text","text":"forged"}]}}',
      createdAt: Math.floor(Date.now() / 1_000) + 2,
      id: "state-foreign",
      pubkey: TEST_IDENTITIES.outsider.pubkey,
    });
    await expect(widget.locator("#live-result")).toHaveText("74°F");

    await emitMcpAppState(page, {
      content: '{"toolResult":{"content":[{"type":"text","text":"older"}]}}',
      createdAt: Math.floor(Date.now() / 1_000),
      id: "state-older",
    });
    await emitMcpAppState(page, {
      content:
        '{"toolResult":{"content":[{"type":"text","text":"duplicate"}]}}',
      createdAt: Math.floor(Date.now() / 1_000) + 1,
      id: "state-newer",
    });
    await expect(widget.locator("#live-result")).toHaveText("74°F");

    // Notifications-only state advances the LWW marker without clearing the
    // guest's existing tool result.
    await emitMcpAppState(page, {
      content: '{"notifications":["still-live"]}',
      createdAt: Math.floor(Date.now() / 1_000) + 3,
      id: "state-no-result",
    });
    await expect(widget.locator("#live-result")).toHaveText("74°F");
    await screenshotRow(page, row, "05-live-state-prop-update");

    await page.getByTestId("channel-random").click();
    await expect.poll(() => mcpAppStateSubscriptionCount(page)).toBe(0);
  });

  test("community switch remount disposes the visible widget state subscription", async ({
    page,
  }) => {
    await installMcpAppsScenario(page, {
      communities: [COMMUNITY_A, COMMUNITY_B],
      featureEnabled: true,
      widgetHtml: LIVE_STATE_WIDGET_HTML,
    });
    await captureMcpAppStateSubscriptionCount(page);
    const anchorEvent = await emitMcpAppAnchor(page, {
      content: "MCP App unavailable.",
      pubkey: TEST_IDENTITIES.alice.pubkey,
      widgetSha256: LIVE_STATE_WIDGET_SHA256,
    });
    await liveStateWidget(messageRow(page, anchorEvent.id));
    await expect.poll(() => mcpAppStateSubscriptionCount(page)).toBe(1);

    await page.getByTestId(`community-rail-button-${COMMUNITY_B.id}`).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.localStorage.getItem("buzz-active-community-id"),
        ),
      )
      .toBe(COMMUNITY_B.id);
    await expect.poll(() => mcpAppStateSubscriptionCount(page)).toBe(0);
  });

  test("delivers a 43101 tool result and serves the verified anchor resource from cache", async ({
    page,
  }) => {
    const scenario = await installMcpAppsScenario(page, {
      featureEnabled: true,
      widgetHtml: INTERACTIVE_WIDGET_HTML,
    });
    await captureMcpAppTauriCalls(page);
    const event = await emitMcpAppAnchor(page, {
      content: "MCP App unavailable.",
      pubkey: TEST_IDENTITIES.alice.pubkey,
      widgetSha256: INTERACTIVE_WIDGET_SHA256,
    });
    const row = messageRow(page, event.id);
    const widget = await interactiveWidget(row);

    await widget.getByRole("button", { name: "Call weather" }).click();
    await expect(row.getByTestId("mcp-app-action-pending")).toBeVisible();
    await screenshotRow(page, row, "05-action-pending");
    const actionId = await waitForActionId(page, 0);
    await waitForMockLiveSubscription(
      page,
      CHANNEL,
      MCP_APP_ACTION_RESULT_KIND,
    );
    await emitMcpAppActionResult(page, actionId);
    await expect(widget.locator("#tool-result")).toHaveText("72°F");
    await expect(widget.locator("#tool-error")).toHaveText("");
    await expect(widget.locator("#tool-response")).toContainText("72°F");
    await screenshotRow(page, row, "06-action-resolved");

    await widget.getByRole("button", { name: "Read anchor resource" }).click();
    await expect(widget.locator("#resource-result")).toContainText(
      "Call weather",
    );
    expect(scenario.widgetFetches()).toBe(1);
    await screenshotRow(page, row, "07-anchor-resource-cache");
  });

  test("times out, retries, then resolves the original widget request", async ({
    page,
  }) => {
    await installMcpAppsScenario(page, {
      featureEnabled: true,
      timeoutCapMs: 50,
      widgetHtml: INTERACTIVE_WIDGET_HTML,
    });
    await captureMcpAppTauriCalls(page);
    const event = await emitMcpAppAnchor(page, {
      content: "MCP App unavailable.",
      pubkey: TEST_IDENTITIES.alice.pubkey,
      widgetSha256: INTERACTIVE_WIDGET_SHA256,
    });
    const row = messageRow(page, event.id);
    const widget = await interactiveWidget(row);

    await widget.getByRole("button", { name: "Call weather" }).click();
    await expect(row.getByTestId("mcp-app-action-timeout")).toBeVisible();
    await screenshotRow(page, row, "08-action-timeout");
    await row.getByTestId("mcp-app-action-retry").click();
    await expect(row.getByTestId("mcp-app-action-pending")).toBeVisible();
    const actionId = await waitForActionId(page, 1);
    await waitForMockLiveSubscription(
      page,
      CHANNEL,
      MCP_APP_ACTION_RESULT_KIND,
    );
    await emitMcpAppActionResult(page, actionId);
    await expect(widget.locator("#tool-result")).toHaveText("72°F");
    await expect(widget.locator("#tool-error")).toHaveText("");
    await expect(widget.locator("#tool-response")).toContainText("72°F");
    await screenshotRow(page, row, "09-action-retry-resolved");
  });

  test("requires link confirmation and cancellation prevents external navigation", async ({
    page,
  }) => {
    await installMcpAppsScenario(page, {
      featureEnabled: true,
      widgetHtml: INTERACTIVE_WIDGET_HTML,
    });
    await captureMcpAppTauriCalls(page);
    const event = await emitMcpAppAnchor(page, {
      content: "MCP App unavailable.",
      pubkey: TEST_IDENTITIES.alice.pubkey,
      widgetSha256: INTERACTIVE_WIDGET_SHA256,
    });
    const row = messageRow(page, event.id);
    const widget = await interactiveWidget(row);

    await widget.getByRole("button", { name: "Open docs" }).click();
    const confirmation = page.getByTestId("mcp-app-link-confirmation");
    await expect(confirmation).toBeVisible();
    await expect(confirmation).toContainText(
      "https://docs.example.test/mcp-app",
    );
    await waitForAnimations(page);
    await confirmation.screenshot({
      path: `${SHOTS}/10-link-confirmation.png`,
    });
    await page.getByTestId("mcp-app-link-cancel").click();
    await expect(confirmation).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as MockWindow).__MCP_APP_OPEN_URL_COMMANDS__ ?? [],
        ),
      )
      .toEqual([]);
  });
});
