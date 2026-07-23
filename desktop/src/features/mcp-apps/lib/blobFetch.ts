import { invoke } from "@tauri-apps/api/core";

import { mediaProxyUrl } from "@/shared/lib/mediaUrl";

/** Widget HTML is deliberately kept small enough to verify in memory. */
export const MAX_MCP_APP_BLOB_BYTES = 1024 * 1024;

export type McpAppBlobFetchErrorCode =
  | "invalid_reference"
  | "fetch"
  | "oversize"
  | "integrity";

/** A safe, machine-readable failure for widget-resource resolution. */
export class McpAppBlobFetchError extends Error {
  readonly code: McpAppBlobFetchErrorCode;

  constructor(code: McpAppBlobFetchErrorCode, message: string) {
    super(message);
    this.name = "McpAppBlobFetchError";
    this.code = code;
  }
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

// Content addresses, rather than URLs, are the cache key: a relay may expose
// the same immutable blob at more than one URL.
const blobCache = new Map<string, Uint8Array>();

function normalizedSha256(expectedSha256: string): string {
  const normalized = expectedSha256.trim().toLowerCase();
  if (!SHA256_HEX.test(normalized)) {
    throw new McpAppBlobFetchError(
      "invalid_reference",
      "MCP App blob reference has an invalid SHA-256",
    );
  }
  return normalized;
}

async function proxyUrlForBlob(url: string): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new McpAppBlobFetchError(
      "invalid_reference",
      "MCP App blob reference has an invalid URL",
    );
  }

  // The native proxy only exposes /media/* and always resolves that path
  // against the active relay, keeping an event-supplied URL off the network.
  if (!parsed.pathname.startsWith("/media/")) {
    throw new McpAppBlobFetchError(
      "invalid_reference",
      "MCP App blob reference is not relay media",
    );
  }

  let port: number;
  try {
    port = await invoke<number>("get_media_proxy_port");
  } catch {
    throw new McpAppBlobFetchError(
      "fetch",
      "MCP App media proxy is unavailable",
    );
  }

  if (!Number.isInteger(port) || port <= 0) {
    throw new McpAppBlobFetchError(
      "fetch",
      "MCP App media proxy is unavailable",
    );
  }

  return mediaProxyUrl(
    port,
    `${parsed.pathname.slice("/media/".length)}${parsed.search}`,
  );
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as unknown as BufferSource,
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function readBoundedBody(
  response: Response,
  controller: AbortController,
): Promise<Uint8Array> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const length = Number(declaredLength);
    if (Number.isFinite(length) && length > MAX_MCP_APP_BLOB_BYTES) {
      controller.abort();
      await response.body?.cancel().catch(() => {});
      throw new McpAppBlobFetchError(
        "oversize",
        "MCP App blob exceeds the 1 MiB limit",
      );
    }
  }

  if (!response.body) {
    return new Uint8Array();
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      size += value.byteLength;
      if (size > MAX_MCP_APP_BLOB_BYTES) {
        controller.abort();
        await reader.cancel().catch(() => {});
        throw new McpAppBlobFetchError(
          "oversize",
          "MCP App blob exceeds the 1 MiB limit",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Fetch and verify a widget's HTML blob through the active community's native
 * media proxy. Bytes are only cached after their content address is verified.
 */
export async function fetchMcpAppBlob({
  url,
  expectedSha256,
}: {
  url: string;
  expectedSha256: string;
}): Promise<Uint8Array> {
  const contentAddress = normalizedSha256(expectedSha256);
  const cached = blobCache.get(contentAddress);
  if (cached) return cached.slice();

  const controller = new AbortController();
  let response: Response;
  try {
    response = await fetch(await proxyUrlForBlob(url), {
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof McpAppBlobFetchError) throw error;
    throw new McpAppBlobFetchError("fetch", "Failed to fetch MCP App blob");
  }

  if (!response.ok) {
    throw new McpAppBlobFetchError(
      "fetch",
      `Failed to fetch MCP App blob: HTTP ${response.status}`,
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(response, controller);
  } catch (error) {
    if (error instanceof McpAppBlobFetchError) throw error;
    throw new McpAppBlobFetchError("fetch", "Failed to read MCP App blob");
  }
  if ((await sha256Hex(bytes)) !== contentAddress) {
    throw new McpAppBlobFetchError(
      "integrity",
      "MCP App blob SHA-256 does not match its reference",
    );
  }

  blobCache.set(contentAddress, bytes);
  return bytes.slice();
}

/** Clear verified widget bytes when switching communities. */
export function resetMcpAppBlobCache(): void {
  blobCache.clear();
}
