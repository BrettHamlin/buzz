import * as React from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

import type { McpAppAnchor } from "@/features/mcp-apps/lib/appEvents";
import {
  McpAppActionInteractionController,
  McpAppLinkConfirmationGate,
  actionResultValue,
  anchorResourceResult,
  type McpAppActionPublisher,
  type McpAppActionStatus,
  type McpAppLinkRequest,
} from "@/features/mcp-apps/lib/mcpAppInteractions";
import { publishMcpAppAction } from "@/features/mcp-apps/lib/relayBridge";
import { useTheme } from "@/shared/theme/ThemeProvider";
import { McpAppPending } from "./McpAppPending";

const AppRenderer = React.lazy(async () => {
  const module = await import("@mcp-ui/client");
  return { default: module.AppRenderer };
});

const RENDERER_FAILURE_TEXT = "MCP App unavailable.";
const MCP_APP_HOST_CAPABILITIES: Record<string, never> = {};

export type McpAppFrameProps = {
  /** HTML verified by fetchMcpAppBlob before it reaches the app renderer. */
  html: string;
  /** D1-validated anchor; no raw relay event enters the renderer. */
  anchor: McpAppAnchor;
  /** A trusted active-community relay URL, not an event-supplied blob URL. */
  relayUrl: string;
  /** Latest verified 30178 result for this mounted widget instance. */
  liveResult?: unknown;
  /** Test-only/narrow integration seam; production uses the verified D6 bridge. */
  interactionDependencies?: McpAppFrameInteractionDependencies;
};

export type McpAppFrameInteractionDependencies = {
  publishAction?: McpAppActionPublisher;
  openExternalLink?: (url: string) => Promise<void>;
  actionTimeoutMs?: number;
};

type AppRendererComponentProps = {
  html: string;
  hostCapabilities: Record<string, never>;
  hostContext: { theme: "dark" | "light" };
  onError: (error: Error) => void;
  onCallTool: (params: Record<string, unknown>) => Promise<unknown>;
  onOpenLink: (params: { url: string }) => Promise<Record<string, never>>;
  onReadResource: (params: Record<string, unknown>) => Promise<unknown>;
  sandbox: {
    csp: { connectDomains: string[] };
    url: URL;
  };
  toolInput?: Record<string, unknown>;
  toolName: string;
  toolResult?: unknown;
};

type AppRendererComponent = React.ComponentType<AppRendererComponentProps>;

export type McpAppFrameRendererProps = McpAppFrameProps & {
  isDark: boolean;
  renderer: AppRendererComponent;
};

function defaultOpenExternalLink(url: string): Promise<void> {
  return openUrl(url);
}

function McpAppLinkConfirmation({
  request,
  onCancel,
  onConfirm,
}: {
  request: McpAppLinkRequest | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!request) return null;

  return (
    <div
      aria-describedby="mcp-app-link-confirmation-url"
      aria-modal="true"
      className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4"
      data-testid="mcp-app-link-confirmation"
      role="alertdialog"
    >
      <div className="grid w-full max-w-md gap-4 rounded-2xl bg-background p-6 shadow-2xl">
        <h2 className="text-xl font-semibold">Open external link?</h2>
        <p className="text-sm text-muted-foreground">
          This MCP App wants to open:
        </p>
        <code
          className="break-all rounded-md bg-muted p-2 text-sm"
          data-testid="mcp-app-link-confirmation-url"
          id="mcp-app-link-confirmation-url"
        >
          {request.url}
        </code>
        <div className="flex justify-end gap-2">
          <button
            className="rounded-md border border-border px-3 py-1 text-sm hover:bg-muted"
            data-testid="mcp-app-link-cancel"
            onClick={onCancel}
            type="button"
          >
            Cancel
          </button>
          <button
            className="rounded-md bg-primary px-3 py-1 text-sm text-primary-foreground"
            data-testid="mcp-app-link-confirm"
            onClick={onConfirm}
            type="button"
          >
            Open link
          </button>
        </div>
      </div>
    </div>
  );
}

type RendererBoundaryProps = {
  children: React.ReactNode;
  onError: () => void;
};

type RendererBoundaryState = {
  failed: boolean;
};

class RendererBoundary extends React.Component<
  RendererBoundaryProps,
  RendererBoundaryState
> {
  state: RendererBoundaryState = { failed: false };

  static getDerivedStateFromError(): RendererBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    console.error("[McpAppFrame] MCP App renderer failed", error);
    this.props.onError();
  }

  render() {
    return this.state.failed ? <McpAppFrameFallback /> : this.props.children;
  }
}

function McpAppFrameFallback() {
  return (
    <div className="p-3 text-sm text-muted-foreground" role="status">
      {RENDERER_FAILURE_TEXT}
    </div>
  );
}

function relaySandbox(relayUrl: string) {
  try {
    const relay = new URL(relayUrl);
    if (relay.protocol !== "ws:" && relay.protocol !== "wss:") return null;

    relay.protocol = relay.protocol === "wss:" ? "https:" : "http:";
    relay.pathname = "/app-sandbox/";
    relay.search = "";
    relay.hash = "";

    return {
      csp: { connectDomains: [relay.origin] },
      url: relay,
    };
  } catch {
    return null;
  }
}

function recordPayload(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function McpAppFrameRenderer({
  anchor,
  html,
  interactionDependencies,
  isDark,
  liveResult,
  relayUrl,
  renderer: Renderer,
}: McpAppFrameRendererProps) {
  const [failedAnchorId, setFailedAnchorId] = React.useState<string | null>(
    null,
  );
  const sandbox = React.useMemo(() => relaySandbox(relayUrl), [relayUrl]);
  const rendererFailed = failedAnchorId === anchor.id;
  const publishAction =
    interactionDependencies?.publishAction ?? publishMcpAppAction;
  const openExternalLink =
    interactionDependencies?.openExternalLink ?? defaultOpenExternalLink;
  const actionTimeoutMs = interactionDependencies?.actionTimeoutMs;
  const [actionState, setActionState] = React.useState<{
    anchorId: string;
    status: McpAppActionStatus;
  }>({ anchorId: anchor.id, status: { kind: "idle" } });
  const [linkRequest, setLinkRequest] =
    React.useState<McpAppLinkRequest | null>(null);
  const actionController = React.useMemo(
    () =>
      new McpAppActionInteractionController(publishAction, (status) =>
        setActionState({ anchorId: anchor.id, status }),
      ),
    [anchor.id, publishAction],
  );
  const linkGate = React.useMemo(
    () => new McpAppLinkConfirmationGate(openExternalLink, setLinkRequest),
    [openExternalLink],
  );

  React.useEffect(() => {
    return () => {
      actionController.cancel();
      linkGate.dismissAll();
    };
  }, [actionController, linkGate]);

  if (!sandbox || rendererFailed) return <McpAppFrameFallback />;

  const actionInput = (method: string, params: unknown) => ({
    anchor,
    agentPubkey: anchor.pubkey,
    method,
    params,
    timeoutMs: actionTimeoutMs,
  });

  return (
    <div className="relative" data-testid="mcp-app-frame">
      <RendererBoundary
        key={anchor.id}
        onError={() => setFailedAnchorId(anchor.id)}
      >
        <React.Suspense fallback={<McpAppFrameFallback />}>
          <Renderer
            html={html}
            hostCapabilities={MCP_APP_HOST_CAPABILITIES}
            hostContext={{ theme: isDark ? "dark" : "light" }}
            onCallTool={async (params) =>
              actionResultValue(
                await actionController.start(actionInput("tools/call", params)),
              )
            }
            onError={(error) => {
              console.error("[McpAppFrame] MCP App renderer failed", error);
              setFailedAnchorId(anchor.id);
            }}
            onOpenLink={(params) => linkGate.request(params.url)}
            onReadResource={async (params) => {
              const cached = anchorResourceResult(anchor, html, params);
              if (cached) return cached;
              return actionResultValue(
                await actionController.start(
                  actionInput("resources/read", params),
                ),
              );
            }}
            sandbox={sandbox}
            toolInput={recordPayload(anchor.app.toolInput)}
            toolName={anchor.tool}
            // D1 accepts any JSON result, while the upstream SDK's type only
            // expresses the narrower MCP CallToolResult shape. The verified D1
            // value is intentionally forwarded unchanged to the guest frame.
            // AppFrame sends ui/notifications/tool-result when this prop changes.
            // `undefined` means no live state yet; JSON null is a real result.
            toolResult={
              (liveResult === undefined
                ? anchor.app.toolResult
                : liveResult) as never
            }
          />
        </React.Suspense>
      </RendererBoundary>
      <McpAppPending
        onRetry={() => actionController.retry()}
        status={
          actionState.anchorId === anchor.id
            ? actionState.status
            : { kind: "idle" }
        }
      />
      <McpAppLinkConfirmation
        onCancel={() => linkGate.cancel()}
        onConfirm={() => void linkGate.confirm()}
        request={linkRequest}
      />
    </div>
  );
}

/**
 * Render a verified MCP App inside the relay-origin sandbox without an MCP
 * client. D4 owns timeline integration; this component deliberately has no
 * relay bridge or action handlers outside this feature boundary.
 */
export function McpAppFrame(props: McpAppFrameProps) {
  const { isDark } = useTheme();

  return (
    <McpAppFrameRenderer
      {...props}
      isDark={isDark}
      renderer={AppRenderer as unknown as AppRendererComponent}
    />
  );
}
