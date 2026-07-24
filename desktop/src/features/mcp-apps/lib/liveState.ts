import * as React from "react";

import { relayClient } from "@/shared/api/relayClient";
import type { RelaySubscriptionFilter } from "@/shared/api/relayClientShared";
import type { RelayEvent } from "@/shared/api/types";
import { KIND_MCP_APP_STATE } from "@/shared/constants/kinds";

import {
  compareMcpAppStateLatest,
  parseMcpAppState,
  parseMcpAppStatePayload,
  type McpAppAnchor,
  type McpAppState,
  type McpAppStatePayload,
} from "./appEvents";
import { fetchMcpAppBlob } from "./blobFetch";

type Unsubscribe = () => void | Promise<void>;

/** Minimal relay contract for the widget-instance live-state subscriber. */
export type McpAppLiveStateRelay = {
  subscribeLive(
    filter: RelaySubscriptionFilter,
    onEvent: (event: RelayEvent) => void,
  ): Promise<Unsubscribe>;
};

export type McpAppLiveStateDependencies = {
  relay: McpAppLiveStateRelay;
  fetchBlob: typeof fetchMcpAppBlob;
};

const defaultDependencies: McpAppLiveStateDependencies = {
  relay: relayClient,
  fetchBlob: fetchMcpAppBlob,
};

function dispose(unsubscribe: Unsubscribe | null): void {
  if (!unsubscribe) return;
  try {
    void Promise.resolve(unsubscribe()).catch(() => {});
  } catch {
    // A relay teardown failure cannot justify retaining an instance listener.
  }
}

function hasToolResult(payload: McpAppStatePayload): boolean {
  return Object.hasOwn(payload, "toolResult");
}

async function resolvePayload(
  state: McpAppState,
  fetchBlob: typeof fetchMcpAppBlob,
): Promise<McpAppStatePayload | null> {
  if (state.payload.source === "inline") return state.payload.value;

  try {
    const bytes = await fetchBlob({
      url: state.payload.blob.url,
      expectedSha256: state.payload.blob.sha256,
    });
    const parsed = parseMcpAppStatePayload(new TextDecoder().decode(bytes));
    return parsed.ok ? parsed.value : null;
  } catch {
    return null;
  }
}

/**
 * Subscribe one already-visible widget to the relay's latest-replaceable
 * state. This is deliberately per instance: two visible copies of an anchor
 * must each be able to update their mounted guest frame independently.
 */
export function subscribeMcpAppLiveState(
  anchor: Pick<McpAppAnchor, "id" | "pubkey" | "createdAt" | "instance">,
  onToolResult: (toolResult: unknown) => void,
  dependencies: McpAppLiveStateDependencies = defaultDependencies,
): () => void {
  let disposed = false;
  let unsubscribe: Unsubscribe | null = null;
  let applied = { createdAt: anchor.createdAt, id: anchor.id };
  const pending = new Set<string>();

  const consume = async (event: RelayEvent) => {
    if (disposed) return;

    const parsed = parseMcpAppState(event);
    if (!parsed.ok) return;
    const state = parsed.value;

    // Relay filters reduce traffic only. Bind every payload to the reviewed
    // anchor again because a relay can send an event outside its requested
    // filter, and 30178's CLI wire carries d (not h).
    if (state.pubkey !== anchor.pubkey || state.instance !== anchor.instance) {
      return;
    }
    if (compareMcpAppStateLatest(state, applied) >= 0) return;

    const key = `${state.createdAt}:${state.id}`;
    if (pending.has(key)) return;
    pending.add(key);
    const payload = await resolvePayload(state, dependencies.fetchBlob);
    pending.delete(key);

    // A newer event could have completed while an older blob was resolving.
    if (disposed || !payload || compareMcpAppStateLatest(state, applied) >= 0) {
      return;
    }

    applied = { createdAt: state.createdAt, id: state.id };
    // A valid state can update notifications without a tool result. It still
    // advances the LWW marker, but must never erase the mounted guest's result.
    if (hasToolResult(payload)) onToolResult(payload.toolResult);
  };

  void dependencies.relay
    .subscribeLive(
      {
        kinds: [KIND_MCP_APP_STATE],
        authors: [anchor.pubkey],
        "#d": [anchor.instance],
        limit: 1,
      },
      (event) => {
        void consume(event);
      },
    )
    .then((lateUnsubscribe) => {
      if (disposed) dispose(lateUnsubscribe);
      else unsubscribe = lateUnsubscribe;
    })
    .catch(() => {
      // The existing anchor remains usable if a best-effort live subscription
      // cannot be established.
    });

  return () => {
    disposed = true;
    dispose(unsubscribe);
  };
}

/** Component-scoped state hook, keyed solely by the reviewed anchor identity. */
export function useMcpAppLiveState(
  anchor: Pick<McpAppAnchor, "id" | "pubkey" | "createdAt" | "instance"> | null,
): unknown | undefined {
  const [liveResult, setLiveResult] = React.useState<unknown>();
  const anchorId = anchor?.id;
  const anchorPubkey = anchor?.pubkey;
  const anchorCreatedAt = anchor?.createdAt;
  const anchorInstance = anchor?.instance;

  React.useEffect(() => {
    setLiveResult(undefined);
    if (
      anchorId === undefined ||
      anchorPubkey === undefined ||
      anchorCreatedAt === undefined ||
      anchorInstance === undefined
    ) {
      return;
    }
    return subscribeMcpAppLiveState(
      {
        id: anchorId,
        pubkey: anchorPubkey,
        createdAt: anchorCreatedAt,
        instance: anchorInstance,
      },
      setLiveResult,
    );
  }, [anchorCreatedAt, anchorId, anchorInstance, anchorPubkey]);

  return liveResult;
}
