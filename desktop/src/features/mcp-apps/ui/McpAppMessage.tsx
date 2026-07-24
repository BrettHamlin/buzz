import * as React from "react";

import {
  parseMcpAppAnchor,
  type McpAppAnchor,
} from "@/features/mcp-apps/lib/appEvents";
import { fetchMcpAppBlob } from "@/features/mcp-apps/lib/blobFetch";
import { useMcpAppLiveState } from "@/features/mcp-apps/lib/liveState";
import { getRelayWsUrl } from "@/shared/api/tauri";
import { getFeature } from "@/shared/features/manifest";
import { useFeatureEnabled } from "@/shared/features/useFeatureEnabled";
import { Markdown } from "@/shared/ui/markdown";

import { McpAppFrame } from "./McpAppFrame";

type McpAppMessageGateInput = {
  body: string;
  createdAt: number;
  id: string;
  kind?: number;
  signerPubkey?: string;
  tags?: string[][];
};

type McpAppMessageGateOptions = {
  featureEnabled: boolean;
  featureInValidatedManifest: boolean;
  isKnownAgentPubkey: (pubkey: string) => boolean;
};

/**
 * Returns a typed widget anchor only after every timeline trust gate passes.
 *
 * `useFeatureEnabled` intentionally fails open for stable features. MCP Apps
 * are not stable: explicit membership in the validated preview manifest is a
 * separate, fail-closed requirement so a missing or schema-invalid manifest
 * cannot expose a widget.
 */
export function getMcpAppMessageAnchor(
  message: McpAppMessageGateInput,
  {
    featureEnabled,
    featureInValidatedManifest,
    isKnownAgentPubkey,
  }: McpAppMessageGateOptions,
): McpAppAnchor | null {
  if (
    !featureInValidatedManifest ||
    !featureEnabled ||
    !message.signerPubkey ||
    !isKnownAgentPubkey(message.signerPubkey)
  ) {
    return null;
  }

  const parsed = parseMcpAppAnchor({
    id: message.id,
    pubkey: message.signerPubkey,
    created_at: message.createdAt,
    kind: message.kind,
    tags: message.tags ?? [],
    content: message.body,
  });
  return parsed.ok ? parsed.value : null;
}

type VerifiedWidget = {
  anchorId: string;
  html: string;
  relayUrl: string;
};

function useVerifiedWidget(anchor: McpAppAnchor | null): VerifiedWidget | null {
  const [widget, setWidget] = React.useState<VerifiedWidget | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    if (!anchor) {
      setWidget(null);
      return () => {
        cancelled = true;
      };
    }

    void Promise.all([
      getRelayWsUrl(),
      fetchMcpAppBlob({
        url: anchor.blob.url,
        expectedSha256: anchor.blob.sha256,
      }),
    ])
      .then(([relayUrl, bytes]) => {
        if (!cancelled) {
          setWidget({
            anchorId: anchor.id,
            html: new TextDecoder().decode(bytes),
            relayUrl,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setWidget(null);
      });

    return () => {
      cancelled = true;
    };
  }, [anchor]);

  return widget?.anchorId === anchor?.id ? widget : null;
}

/**
 * Timeline integration for kind-40009 anchors. Every non-authorized state is
 * deliberately the ordinary plaintext Markdown fallback.
 */
export function McpAppMessage({
  isKnownAgentPubkey,
  message,
}: {
  isKnownAgentPubkey: (pubkey: string) => boolean;
  message: McpAppMessageGateInput;
}) {
  const featureEnabled = useFeatureEnabled("mcpApps");
  const anchor = React.useMemo(
    () =>
      getMcpAppMessageAnchor(message, {
        featureEnabled,
        featureInValidatedManifest: getFeature("mcpApps") !== undefined,
        isKnownAgentPubkey,
      }),
    [featureEnabled, isKnownAgentPubkey, message],
  );
  const widget = useVerifiedWidget(anchor);
  const liveResult = useMcpAppLiveState(widget ? anchor : null);

  if (!anchor || !widget) {
    return <Markdown className="max-w-full text-sm" content={message.body} />;
  }

  return (
    <McpAppFrame
      anchor={anchor}
      html={widget.html}
      liveResult={liveResult}
      relayUrl={widget.relayUrl}
    />
  );
}
