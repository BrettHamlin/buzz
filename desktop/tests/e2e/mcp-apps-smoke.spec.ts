import { expect, test } from "@playwright/test";

import { waitForAnimations } from "../helpers/animations";
import { installMockBridge, TEST_IDENTITIES } from "../helpers/bridge";
import { FEATURE_OVERRIDES_STORAGE_KEY } from "../helpers/features";

const CHANNEL = "general";
const MCP_APP_KIND = 40009;
const WIDGET_URL = "https://relay.example.test/media/widgets/verified.html";
const PROXIED_WIDGET_URL = "http://127.0.0.1:54321/media/widgets/verified.html";
const SANDBOX_PROXY_GLOB = "http://localhost:3000/app-sandbox/**";
const VERIFIED_WIDGET_HTML =
  "<!doctype html><html><body><main>Verified MCP weather widget</main></body></html>";
const VERIFIED_WIDGET_SHA256 =
  "3c26c7288c618eed9977851094d05d3087ba796bbee9365846d8357e81ca965f";
const SHOTS = "test-results/mcp-apps-smoke";

type MockWindow = Window & {
  __BUZZ_E2E_EMIT_MOCK_MESSAGE__?: (input: {
    channelName: string;
    content: string;
    extraTags?: string[][];
    kind: number;
    pubkey: string;
  }) => { id: string };
  __BUZZ_E2E_HAS_MOCK_LIVE_SUBSCRIPTION__?: (input: {
    channelName: string;
    kind?: number;
  }) => boolean;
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
      body: `<!doctype html><script>parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/sandbox-proxy-ready",params:{}},"*");window.addEventListener("message",(event)=>{if(event.data?.method==="ui/notifications/sandbox-resource-ready"){document.body.innerHTML=event.data.params.html}})</script>`,
      contentType: "text/html",
    });
  });
}

async function installMcpAppsScenario(
  page: import("@playwright/test").Page,
  {
    featureEnabled,
    rendererFailure = false,
  }: { featureEnabled: boolean; rendererFailure?: boolean },
) {
  await seedMcpAppsFeature(page, featureEnabled);
  await installSandboxProxy(page, rendererFailure);
  await page.route(PROXIED_WIDGET_URL, (route) =>
    route.fulfill({ body: VERIFIED_WIDGET_HTML, contentType: "text/html" }),
  );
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
    { seedPreviewFeatures: false },
  );
  await page.goto("/");
  await page.getByTestId(`channel-${CHANNEL}`).click();
  await expect(page.getByTestId("message-timeline")).toBeVisible();
  await waitForMockLiveSubscription(page, CHANNEL, MCP_APP_KIND);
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
  { content, pubkey }: { content: string; pubkey: string },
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
        ["blob", WIDGET_URL, VERIFIED_WIDGET_SHA256, "text/html"],
        ["app", '{"toolInput":{"city":"New York"},"toolResult":{"temp":72}}'],
      ],
    },
  );
  if (!event) throw new Error("mock message emitter is not installed");
  return event;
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

    await expect(row.getByRole("status")).toHaveText("MCP App unavailable.");
    await expect(row.locator("iframe")).toHaveCount(0);
    await screenshotRow(page, row, "04-renderer-failure-fallback");
  });
});
