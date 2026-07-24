import type { McpAppActionInput } from "./relayBridge";
import { McpAppActionTimeoutError } from "./relayBridge";
import type { McpAppActionResult, McpAppAnchor } from "./appEvents";
import { fetchMcpAppBlob } from "./blobFetch";

export type McpAppActionStatus =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "timeout"; error: McpAppActionTimeoutError }
  | { kind: "error"; error: Error };

export type McpAppActionPublisher = (
  input: McpAppActionInput,
) => Promise<McpAppActionResult>;

/** The owning widget frame was replaced before its action could complete. */
export class McpAppActionAbortedError extends Error {
  readonly code = "anchor_replaced";

  constructor() {
    super("MCP App action was cancelled because its widget was replaced.");
    this.name = "McpAppActionAbortedError";
  }
}

/**
 * Keeps a renderer handler promise alive across a user-requested timeout
 * retry. That means a successful retry is delivered to the original widget
 * request, rather than merely clearing a host-side spinner.
 */
export class McpAppActionInteractionController {
  private retryAttempt: (() => void) | null = null;
  private readonly cancelers = new Set<() => void>();
  private readonly publish: McpAppActionPublisher;
  private readonly onStatus: (status: McpAppActionStatus) => void;

  constructor(
    publish: McpAppActionPublisher,
    onStatus: (status: McpAppActionStatus) => void,
  ) {
    this.publish = publish;
    this.onStatus = onStatus;
  }

  start(input: McpAppActionInput): Promise<McpAppActionResult> {
    return new Promise((resolve, reject) => {
      let cancelled = false;
      let settled = false;
      const finish = (
        outcome:
          | { type: "resolve"; result: McpAppActionResult }
          | { type: "reject"; error: Error },
      ) => {
        if (settled || cancelled) return;
        settled = true;
        this.cancelers.delete(cancel);
        if (outcome.type === "resolve") {
          resolve(outcome.result);
        } else {
          reject(outcome.error);
        }
      };
      const cancel = () => {
        if (settled || cancelled) return;
        cancelled = true;
        this.retryAttempt = null;
        this.cancelers.delete(cancel);
        reject(new McpAppActionAbortedError());
      };
      this.cancelers.add(cancel);
      const attempt = () => {
        if (cancelled || settled) return;
        this.retryAttempt = null;
        this.onStatus({ kind: "pending" });
        void this.publish(input).then(
          (result) => {
            if (cancelled || settled) return;
            this.onStatus({ kind: "idle" });
            finish({ type: "resolve", result });
          },
          (error: unknown) => {
            if (cancelled || settled) return;
            if (error instanceof McpAppActionTimeoutError) {
              this.retryAttempt = attempt;
              this.onStatus({ kind: "timeout", error });
              return;
            }

            const normalized =
              error instanceof Error
                ? error
                : new Error("MCP App action failed.");
            this.onStatus({ kind: "error", error: normalized });
            finish({ type: "reject", error: normalized });
          },
        );
      };

      attempt();
    });
  }

  retry(): boolean {
    const attempt = this.retryAttempt;
    if (!attempt) return false;
    attempt();
    return true;
  }

  /** Prevent an outgoing anchor's result or retry from touching a new frame. */
  cancel(): void {
    for (const cancel of [...this.cancelers]) cancel();
    this.retryAttempt = null;
  }
}

type ResourceRequest = { uri?: unknown };

/**
 * The HTML already passed to McpAppFrame was verified by D2. Reuse it when
 * the sandbox asks for that same resource; it must not trigger another fetch.
 */
export function anchorResourceResult(
  anchor: McpAppAnchor,
  html: string,
  request: ResourceRequest,
): { contents: Array<{ uri: string; mimeType: string; text: string }> } | null {
  const uri = request.uri;
  if (
    typeof uri !== "string" ||
    (uri !== anchor.app.resourceUri && uri !== anchor.blob.url)
  ) {
    return null;
  }

  return {
    contents: [
      {
        uri,
        mimeType: anchor.blob.mime,
        text: html,
      },
    ],
  };
}

/** Decode a verified action result for AppRenderer's custom handlers. */
export async function actionResultValue(
  result: McpAppActionResult,
  fetchBlob: typeof fetchMcpAppBlob = fetchMcpAppBlob,
): Promise<unknown> {
  if (result.payload.source === "inline") return result.payload.value;

  const bytes = await fetchBlob({
    url: result.payload.blob.url,
    expectedSha256: result.payload.blob.sha256,
  });
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("MCP App action result blob is not valid JSON.");
  }
}

export type McpAppLinkRequest = { url: string };

/**
 * A small, injectable confirmation gate. No call to the platform opener can
 * occur until confirm() is explicitly invoked for the displayed request.
 */
export class McpAppLinkConfirmationGate {
  private queue: Array<{
    request: McpAppLinkRequest;
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  private confirming = false;
  private readonly openExternalLink: (url: string) => Promise<void>;
  private readonly onChange: (request: McpAppLinkRequest | null) => void;

  constructor(
    openExternalLink: (url: string) => Promise<void>,
    onChange: (request: McpAppLinkRequest | null) => void,
  ) {
    this.openExternalLink = openExternalLink;
    this.onChange = onChange;
  }

  request(url: string): Promise<Record<string, never>> {
    return new Promise((resolve, reject) => {
      this.queue.push({
        request: { url },
        resolve: () => resolve({}),
        reject,
      });
      if (this.queue.length === 1) this.notify();
    });
  }

  cancel(): void {
    const current = this.queue.shift();
    if (!current) return;
    current.resolve();
    this.notify();
  }

  async confirm(): Promise<void> {
    const current = this.queue[0];
    if (!current || this.confirming) return;
    this.confirming = true;

    try {
      await this.openExternalLink(current.request.url);
      current.resolve();
    } catch (error) {
      current.reject(
        error instanceof Error ? error : new Error("Unable to open link."),
      );
    } finally {
      const currentIndex = this.queue.indexOf(current);
      if (currentIndex >= 0) this.queue.splice(currentIndex, 1);
      this.confirming = false;
      this.notify();
    }
  }

  /** Closing or replacing a frame must never leave a queued link opening. */
  dismissAll(): void {
    while (this.queue.length > 0) this.queue.shift()?.resolve();
    this.notify();
  }

  private notify(): void {
    this.onChange(this.queue[0]?.request ?? null);
  }
}
