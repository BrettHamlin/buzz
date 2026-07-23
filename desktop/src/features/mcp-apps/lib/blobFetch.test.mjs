import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  fetchMcpAppBlob,
  MAX_MCP_APP_BLOB_BYTES,
  McpAppBlobFetchError,
  resetMcpAppBlobCache,
} from "./blobFetch.ts";

const MEDIA_URL = "https://relay.example/media/widget.html";
const originalWindow = globalThis.window;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function responseFor(bytes, options = {}) {
  return new Response(bytes, {
    headers: options.contentLength
      ? { "content-length": String(options.contentLength) }
      : undefined,
  });
}

async function withFetch(response, run) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
    resetMcpAppBlobCache();
  }
}

test.beforeEach(() => {
  resetMcpAppBlobCache();
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke(command) {
        assert.equal(command, "get_media_proxy_port");
        return Promise.resolve(54321);
      },
    },
  };
});

test.afterEach(() => {
  globalThis.window = originalWindow;
  resetMcpAppBlobCache();
});

test("fetchMcpAppBlob returns only SHA-256 verified bytes", async () => {
  const bytes = new TextEncoder().encode("<main>verified</main>");
  const originalFetch = globalThis.fetch;
  let requestedUrl;
  globalThis.fetch = async (url) => {
    requestedUrl = url;
    return responseFor(bytes);
  };
  try {
    assert.deepEqual(
      await fetchMcpAppBlob({ url: MEDIA_URL, expectedSha256: sha256(bytes) }),
      bytes,
    );
    assert.equal(
      requestedUrl,
      "http://127.0.0.1:54321/media/widget.html",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchMcpAppBlob skips a second fetch for the same content address", async () => {
  const bytes = new TextEncoder().encode("<main>same-url-cache</main>");
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetches += 1;
    return responseFor(bytes);
  };
  try {
    const reference = { url: MEDIA_URL, expectedSha256: sha256(bytes) };
    await fetchMcpAppBlob(reference);
    await fetchMcpAppBlob(reference);
    assert.equal(fetches, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchMcpAppBlob uses its normalized content-address cache across URLs", async () => {
  const bytes = new TextEncoder().encode("<main>cached</main>");
  const expectedSha256 = sha256(bytes);
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetches += 1;
    return responseFor(bytes);
  };
  try {
    await fetchMcpAppBlob({ url: MEDIA_URL, expectedSha256 });
    await fetchMcpAppBlob({
      url: "https://other.example/media/also-widget.html",
      expectedSha256: expectedSha256.toUpperCase(),
    });
    assert.equal(fetches, 1);
  } finally {
    globalThis.fetch = originalFetch;
    resetMcpAppBlobCache();
  }
});

test("fetchMcpAppBlob does not cache an integrity mismatch", async () => {
  const bytes = new TextEncoder().encode("<main>untrusted</main>");
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetches += 1;
    return responseFor(bytes);
  };
  const expectedSha256 = sha256(new TextEncoder().encode("different"));
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(
        fetchMcpAppBlob({ url: MEDIA_URL, expectedSha256 }),
        (error) =>
          error instanceof McpAppBlobFetchError && error.code === "integrity",
      );
    }
    assert.equal(fetches, 2);
  } finally {
    globalThis.fetch = originalFetch;
    resetMcpAppBlobCache();
  }
});

test("resetMcpAppBlobCache clears verified widget bytes", async () => {
  const bytes = new TextEncoder().encode("<main>reset</main>");
  const expectedSha256 = sha256(bytes);
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetches += 1;
    return responseFor(bytes);
  };
  try {
    await fetchMcpAppBlob({ url: MEDIA_URL, expectedSha256 });
    resetMcpAppBlobCache();
    await fetchMcpAppBlob({ url: MEDIA_URL, expectedSha256 });
    assert.equal(fetches, 2);
  } finally {
    globalThis.fetch = originalFetch;
    resetMcpAppBlobCache();
  }
});

test("fetchMcpAppBlob rejects an oversized declared response before reading it", async () => {
  const bytes = new Uint8Array([1]);
  await withFetch(
    responseFor(bytes, { contentLength: MAX_MCP_APP_BLOB_BYTES + 1 }),
    async () => {
      await assert.rejects(
        fetchMcpAppBlob({ url: MEDIA_URL, expectedSha256: sha256(bytes) }),
        (error) =>
          error instanceof McpAppBlobFetchError && error.code === "oversize",
      );
    },
  );
});

test("fetchMcpAppBlob aborts a body that exceeds a misleading Content-Length", async () => {
  const chunks = [
    new Uint8Array(600 * 1024),
    new Uint8Array(600 * 1024),
    new Uint8Array(600 * 1024),
  ];
  let reads = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      reads += 1;
      controller.enqueue(chunks[reads - 1]);
      if (reads === chunks.length) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  const response = new Response(stream, {
    headers: { "content-length": "512" },
  });
  await withFetch(response, async () => {
    await assert.rejects(
      fetchMcpAppBlob({
        url: MEDIA_URL,
        expectedSha256: "a".repeat(64),
      }),
      (error) =>
        error instanceof McpAppBlobFetchError && error.code === "oversize",
    );
  });
  assert.equal(cancelled, true);
  assert.equal(reads, 2, "the reader stops before buffering the full body");
});
