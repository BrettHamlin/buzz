import * as React from "react";

import type { McpAppAnchor } from "@/features/mcp-apps/lib/appEvents";
import { useTheme } from "@/shared/theme/ThemeProvider";

const AppRenderer = React.lazy(async () => {
  const module = await import("@mcp-ui/client");
  return { default: module.AppRenderer };
});

const RENDERER_FAILURE_TEXT = "MCP App unavailable.";

export type McpAppFrameProps = {
  /** HTML verified by fetchMcpAppBlob before it reaches the app renderer. */
  html: string;
  /** D1-validated anchor; no raw relay event enters the renderer. */
  anchor: McpAppAnchor;
  /** A trusted active-community relay URL, not an event-supplied blob URL. */
  relayUrl: string;
};

type AppRendererComponentProps = {
  html: string;
  hostCapabilities: Record<string, never>;
  hostContext: { theme: "dark" | "light" };
  onError: (error: Error) => void;
  onOpenLink: (params: { url: string }) => Promise<Record<string, never>>;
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
  isDark,
  relayUrl,
  renderer: Renderer,
}: McpAppFrameRendererProps) {
  const [failedAnchorId, setFailedAnchorId] = React.useState<string | null>(
    null,
  );
  const sandbox = React.useMemo(() => relaySandbox(relayUrl), [relayUrl]);
  const rendererFailed = failedAnchorId === anchor.id;

  if (!sandbox || rendererFailed) return <McpAppFrameFallback />;

  return (
    <RendererBoundary
      key={anchor.id}
      onError={() => setFailedAnchorId(anchor.id)}
    >
      <React.Suspense fallback={<McpAppFrameFallback />}>
        <Renderer
          html={html}
          hostCapabilities={{}}
          hostContext={{ theme: isDark ? "dark" : "light" }}
          onError={(error) => {
            console.error("[McpAppFrame] MCP App renderer failed", error);
            setFailedAnchorId(anchor.id);
          }}
          onOpenLink={async (_params) => {
            console.info("[McpAppFrame] Ignored MCP App link request");
            return {};
          }}
          sandbox={sandbox}
          toolInput={recordPayload(anchor.app.toolInput)}
          toolName={anchor.tool}
          // D1 accepts any JSON result, while the upstream SDK's type only
          // expresses the narrower MCP CallToolResult shape. The verified D1
          // value is intentionally forwarded unchanged to the guest frame.
          toolResult={anchor.app.toolResult as never}
        />
      </React.Suspense>
    </RendererBoundary>
  );
}

/**
 * Render a verified MCP App inside the relay-origin sandbox without an MCP
 * client. D4 owns timeline integration; this component deliberately has no
 * relay bridge or action handlers.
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
