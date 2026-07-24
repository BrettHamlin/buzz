import { relayClient } from "@/shared/api/relayClient";
import type { RelaySubscriptionFilter } from "@/shared/api/relayClientShared";
import { signRelayEvent } from "@/shared/api/tauri";
import type { RelayEvent } from "@/shared/api/types";
import {
  KIND_MCP_APP_ACTION,
  KIND_MCP_APP_ACTION_RESULT,
} from "@/shared/constants/kinds";
import {
  parseMcpAppActionResult,
  type McpAppActionResult,
  type McpAppAnchor,
} from "./appEvents";

/** Agent turns can take appreciably longer than ordinary relay operations. */
export const DEFAULT_MCP_APP_ACTION_TIMEOUT_MS = 120_000;

/** Input required to publish and await one MCP App action. */
export type McpAppActionInput = {
  /** The verified widget anchor that owns this action's addressing. */
  anchor: Pick<McpAppAnchor, "id" | "pubkey" | "channelId" | "instance">;
  /** The managed agent that should receive the action. */
  agentPubkey: string;
  /** JSON-RPC method requested by the sandboxed MCP App. */
  method: string;
  /** JSON-RPC method parameters requested by the sandboxed MCP App. */
  params: unknown;
  /** How long to wait for the agent-authored result after subscription. */
  timeoutMs?: number;
};

type Unsubscribe = () => void | Promise<void>;

/** Narrow relay surface used by the action bridge. */
export type McpAppRelayBridgeClient = {
  subscribeLive(
    filter: RelaySubscriptionFilter,
    onEvent: (event: RelayEvent) => void,
  ): Promise<Unsubscribe>;
  publishEvent(
    event: RelayEvent,
    timeoutMessage: string,
    sendErrorMessage: string,
  ): Promise<RelayEvent>;
};

/** Injectable bridge dependencies for isolated protocol tests. */
export type McpAppRelayBridgeDependencies = {
  relay: McpAppRelayBridgeClient;
  sign: (input: {
    kind: number;
    content: string;
    tags: string[][];
  }) => Promise<RelayEvent>;
};

const defaultDependencies: McpAppRelayBridgeDependencies = {
  relay: relayClient,
  sign: signRelayEvent,
};

type PendingAction = {
  actionId: string;
  anchorPubkey: string;
  channelId: string;
  instance: string;
  timeout: ReturnType<typeof setTimeout> | null;
  unsubscribe: Unsubscribe | null;
  resolve: (result: McpAppActionResult) => void;
  reject: (error: Error) => void;
};

// This registry is deliberately module-scoped because results arrive through a
// relay subscription instead of a component lifecycle. It must be reset on a
// community switch; see resetMcpAppRelayBridge().
const pendingActions = new Map<string, PendingAction>();
let communityGeneration = 0;

/** A result did not arrive before the configured action timeout elapsed. */
export class McpAppActionTimeoutError extends Error {
  readonly code = "timeout";

  constructor(actionId: string, timeoutMs: number) {
    super(
      `MCP App action ${actionId} did not receive a result within ${timeoutMs}ms.`,
    );
    this.name = "McpAppActionTimeoutError";
  }
}

/** The active community changed before a pending action could complete. */
export class McpAppActionCommunityResetError extends Error {
  readonly code = "community_reset";

  constructor() {
    super("MCP App action was cancelled because the active community changed.");
    this.name = "McpAppActionCommunityResetError";
  }
}

/** A signed action ID is already awaiting a result in this community. */
export class McpAppActionCollisionError extends Error {
  readonly code = "action_id_collision";

  constructor(actionId: string) {
    super(`MCP App action ${actionId} is already pending.`);
    this.name = "McpAppActionCollisionError";
  }
}

function disposeSubscription(unsubscribe: Unsubscribe | null): void {
  if (!unsubscribe) return;
  try {
    void Promise.resolve(unsubscribe()).catch(() => {});
  } catch {
    // Subscription disposal is best-effort. It must never prevent the action
    // promise from settling or leave its registry entry behind.
  }
}

function isPending(action: PendingAction): boolean {
  return pendingActions.get(action.actionId) === action;
}

function settlePending(
  action: PendingAction,
  outcome:
    | { type: "resolve"; result: McpAppActionResult }
    | { type: "reject"; error: Error },
): void {
  if (!isPending(action)) return;

  pendingActions.delete(action.actionId);
  if (action.timeout !== null) clearTimeout(action.timeout);
  disposeSubscription(action.unsubscribe);

  if (outcome.type === "resolve") action.resolve(outcome.result);
  else action.reject(outcome.error);
}

function validateTimeout(timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      "MCP App action timeout must be a positive finite number.",
    );
  }
}

function handleResultEvent(event: RelayEvent): void {
  const parsed = parseMcpAppActionResult(event);
  if (!parsed.ok) return;

  const action = pendingActions.get(parsed.value.actionId);
  if (!action) return;

  // Never trust a relay filter alone. The callback can receive replayed or
  // forged events, so bind all addressing to the pending action and require
  // the raw result signer to be the verified anchor signer.
  if (
    parsed.value.pubkey !== action.anchorPubkey ||
    parsed.value.channelId !== action.channelId ||
    parsed.value.instance !== action.instance
  ) {
    return;
  }

  settlePending(action, { type: "resolve", result: parsed.value });
}

/**
 * Publish an MCP App action and resolve with its agent-authored result.
 *
 * The result subscription is established before the action is published to
 * prevent a fast agent response from racing the subscriber. Passing explicit
 * dependencies keeps the protocol boundary unit-testable without a UI.
 */
export function publishMcpAppAction(
  input: McpAppActionInput,
  dependencies: McpAppRelayBridgeDependencies = defaultDependencies,
): Promise<McpAppActionResult> {
  return new Promise((resolve, reject) => {
    void startAction(input, dependencies, resolve, reject);
  });
}

async function startAction(
  input: McpAppActionInput,
  dependencies: McpAppRelayBridgeDependencies,
  resolve: (result: McpAppActionResult) => void,
  reject: (error: Error) => void,
): Promise<void> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_MCP_APP_ACTION_TIMEOUT_MS;
  let pending: PendingAction | null = null;

  try {
    validateTimeout(timeoutMs);
    const generation = communityGeneration;
    const event = await dependencies.sign({
      kind: KIND_MCP_APP_ACTION,
      content: JSON.stringify({ method: input.method, params: input.params }),
      tags: [
        ["h", input.anchor.channelId],
        ["e", input.anchor.id],
        ["p", input.agentPubkey],
        ["instance", input.anchor.instance],
      ],
    });

    if (generation !== communityGeneration) {
      reject(new McpAppActionCommunityResetError());
      return;
    }

    // Nostr event IDs are normally unique, but a deterministic signer or test
    // double can return the same ID twice. Never replace an existing waiter:
    // doing so would orphan its promise and subscription. The second caller
    // receives a typed rejection before it can subscribe or publish.
    if (pendingActions.has(event.id)) {
      reject(new McpAppActionCollisionError(event.id));
      return;
    }

    pending = {
      actionId: event.id,
      anchorPubkey: input.anchor.pubkey,
      channelId: input.anchor.channelId,
      instance: input.anchor.instance,
      timeout: null,
      unsubscribe: null,
      resolve,
      reject,
    };
    pendingActions.set(event.id, pending);

    const unsubscribe = await dependencies.relay.subscribeLive(
      {
        kinds: [KIND_MCP_APP_ACTION_RESULT],
        "#e": [event.id],
        "#h": [input.anchor.channelId],
        "#instance": [input.anchor.instance],
        limit: 0,
      },
      handleResultEvent,
    );
    pending.unsubscribe = unsubscribe;

    // A community reset or a result received by a synchronous fake subscriber
    // may have settled this action while subscribeLive was awaiting.
    if (!isPending(pending)) {
      disposeSubscription(unsubscribe);
      return;
    }

    const activePending = pending;
    activePending.timeout = setTimeout(() => {
      settlePending(activePending, {
        type: "reject",
        error: new McpAppActionTimeoutError(event.id, timeoutMs),
      });
    }, timeoutMs);

    await dependencies.relay.publishEvent(
      event,
      "Timed out publishing MCP App action.",
      "Failed to publish MCP App action.",
    );
  } catch (error) {
    const normalized =
      error instanceof Error
        ? error
        : new Error("Failed to publish MCP App action.");
    if (pending) {
      settlePending(pending, { type: "reject", error: normalized });
    } else {
      reject(normalized);
    }
  }
}

/**
 * Reject and dispose all action waiters scoped to the outgoing community.
 * Called by the community switch reset boundary before the next relay applies.
 */
export function resetMcpAppRelayBridge(): void {
  communityGeneration++;
  for (const pending of [...pendingActions.values()]) {
    settlePending(pending, {
      type: "reject",
      error: new McpAppActionCommunityResetError(),
    });
  }
}
