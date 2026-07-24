import type { McpAppActionStatus } from "@/features/mcp-apps/lib/mcpAppInteractions";

type McpAppPendingProps = {
  status: McpAppActionStatus;
  onRetry: () => void;
};

/** Host-owned status overlay; widget markup never controls this surface. */
export function McpAppPending({ status, onRetry }: McpAppPendingProps) {
  if (status.kind === "idle") return null;

  if (status.kind === "pending") {
    return (
      <div
        aria-live="polite"
        className="absolute inset-0 grid place-items-center bg-background/80 p-3 text-sm text-foreground"
        data-testid="mcp-app-action-pending"
        role="status"
      >
        <span className="animate-pulse">Waiting for the agent…</span>
      </div>
    );
  }

  if (status.kind === "timeout") {
    return (
      <div
        aria-live="assertive"
        className="absolute inset-0 grid place-items-center gap-2 bg-background/90 p-3 text-center text-sm text-foreground"
        data-testid="mcp-app-action-timeout"
        role="alert"
      >
        <span>The agent did not respond in time.</span>
        <button
          className="rounded-md border border-border px-3 py-1 text-sm hover:bg-muted"
          data-testid="mcp-app-action-retry"
          onClick={onRetry}
          type="button"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div
      aria-live="assertive"
      className="absolute inset-0 grid place-items-center bg-background/90 p-3 text-center text-sm text-destructive"
      data-testid="mcp-app-action-error"
      role="alert"
    >
      {status.error.message}
    </div>
  );
}
