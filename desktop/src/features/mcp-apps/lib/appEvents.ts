import { z } from "zod";
import {
  KIND_MCP_APP_ACTION_RESULT,
  KIND_MCP_APP_STATE,
  KIND_STREAM_MESSAGE_MCP_APP,
} from "@/shared/constants/kinds";

/**
 * Maximum UTF-8 payload size accepted from an MCP App event. This applies to
 * the anchor's `app` tag and to inline state/result content before JSON is
 * parsed, keeping hostile relay input bounded.
 */
export const MAX_MCP_APP_PAYLOAD_BYTES = 1_048_576;

const SHA256_HEX = /^[a-fA-F0-9]{64}$/;

const relayEventSchema = z
  .object({
    id: z.string().min(1),
    pubkey: z.string().min(1),
    created_at: z.number().finite().int().nonnegative(),
    kind: z.number().int(),
    tags: z.array(z.array(z.string())),
    content: z.string(),
  })
  .passthrough();

const blobSchema = z.object({
  url: z
    .string()
    .url()
    .refine(
      (value) => {
        const protocol = new URL(value).protocol;
        return protocol === "http:" || protocol === "https:";
      },
      { message: "Widget blob URLs must use HTTP(S)." },
    ),
  sha256: z
    .string()
    .regex(SHA256_HEX, "Expected a 64-character SHA-256 hex digest."),
  mime: z.string().min(1),
});

const anchorPayloadSchema = z
  .object({
    toolInput: z.json().optional(),
    toolResult: z.json().optional(),
    resourceUri: z.string().min(1).optional(),
    csp: z.json().optional(),
  })
  .passthrough();

const statePayloadSchema = z
  .object({
    toolResult: z.json().optional(),
    notifications: z.json().optional(),
  })
  .passthrough();

export type McpAppBlob = z.infer<typeof blobSchema>;
export type McpAppAnchorPayload = z.infer<typeof anchorPayloadSchema>;
export type McpAppStatePayload = z.infer<typeof statePayloadSchema>;
export type McpAppResultPayload = z.infer<ReturnType<typeof z.json>>;

type ParsedRelayEvent = z.infer<typeof relayEventSchema>;

export type McpAppInlinePayload<T> = {
  source: "inline";
  value: T;
};

export type McpAppBlobPayload = {
  source: "blob";
  blob: McpAppBlob;
};

export type McpAppEventPayload<T> = McpAppInlinePayload<T> | McpAppBlobPayload;

export type McpAppAnchor = {
  id: string;
  pubkey: string;
  createdAt: number;
  channelId: string;
  instance: string;
  tool: string;
  blob: McpAppBlob;
  app: McpAppAnchorPayload;
  fallback: string;
};

export type McpAppState = {
  id: string;
  pubkey: string;
  createdAt: number;
  instance: string;
  payload: McpAppEventPayload<McpAppStatePayload>;
};

export type McpAppActionResult = {
  id: string;
  pubkey: string;
  createdAt: number;
  channelId: string;
  actionId: string;
  instance: string;
  payload: McpAppEventPayload<McpAppResultPayload>;
};

export type McpAppParseErrorCode =
  | "invalid_event"
  | "wrong_kind"
  | "missing_tag"
  | "invalid_tag"
  | "oversized_payload"
  | "invalid_json";

export type McpAppParseError = {
  code: McpAppParseErrorCode;
  message: string;
};

export type McpAppParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: McpAppParseError };

function failure(
  code: McpAppParseErrorCode,
  message: string,
): McpAppParseResult<never> {
  return { ok: false, error: { code, message } };
}

function parseRelayEvent(input: unknown): McpAppParseResult<ParsedRelayEvent> {
  const parsed = relayEventSchema.safeParse(input);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : failure(
        "invalid_event",
        "Event does not match the required relay event shape.",
      );
}

function parseKind(
  input: unknown,
  expectedKind: number,
): McpAppParseResult<ParsedRelayEvent> {
  const event = parseRelayEvent(input);
  if (!event.ok) return event;
  if (event.value.kind !== expectedKind) {
    return failure("wrong_kind", `Expected kind ${expectedKind}.`);
  }
  return event;
}

function getSingleTag(
  tags: readonly string[][],
  name: string,
  length: number,
): McpAppParseResult<string[]> {
  const matches = tags.filter((tag) => tag[0] === name);
  if (matches.length === 0) {
    return failure("missing_tag", `Missing required ${name} tag.`);
  }
  if (matches.length !== 1 || matches[0]?.length !== length) {
    return failure(
      "invalid_tag",
      `Expected one ${name} tag with ${length} elements.`,
    );
  }
  return { ok: true, value: matches[0] as string[] };
}

function parseRequiredTagValue(
  tags: readonly string[][],
  name: string,
  length = 2,
): McpAppParseResult<string> {
  const tag = getSingleTag(tags, name, length);
  if (!tag.ok) return tag;
  const value = tag.value[1];
  return typeof value === "string" && value.length > 0
    ? { ok: true, value }
    : failure("invalid_tag", `The ${name} tag requires a non-empty value.`);
}

function parseWidgetBlob(
  tags: readonly string[][],
): McpAppParseResult<McpAppBlob> {
  // The result blob is deliberately a five-element tag ending in "result".
  // Only a four-element blob tag is a widget resource.
  const matches = tags.filter((tag) => tag[0] === "blob" && tag.length === 4);
  if (matches.length === 0) {
    return failure("missing_tag", "Missing required widget blob tag.");
  }
  if (matches.length !== 1) {
    return failure(
      "invalid_tag",
      "Expected exactly one four-element widget blob tag.",
    );
  }
  const parsed = blobSchema.safeParse({
    url: matches[0]?.[1],
    sha256: matches[0]?.[2],
    mime: matches[0]?.[3],
  });
  return parsed.success
    ? { ok: true, value: parsed.data }
    : failure(
        "invalid_tag",
        "Widget blob URL, SHA-256, or MIME type is invalid.",
      );
}

function parseResultBlob(
  tags: readonly string[][],
): McpAppParseResult<McpAppBlob> {
  const blobTags = tags.filter((tag) => tag[0] === "blob");
  const matches = blobTags.filter(
    (tag) => tag.length === 5 && tag[4] === "result",
  );
  if (matches.length === 0) {
    return blobTags.length === 0
      ? failure("missing_tag", "Missing required result blob tag.")
      : failure(
          "invalid_tag",
          'Expected one five-element result blob tag ending in "result".',
        );
  }
  if (matches.length !== 1) {
    return failure(
      "invalid_tag",
      "Expected exactly one five-element result blob tag.",
    );
  }
  const parsed = blobSchema.safeParse({
    url: matches[0]?.[1],
    sha256: matches[0]?.[2],
    mime: matches[0]?.[3],
  });
  return parsed.success
    ? { ok: true, value: parsed.data }
    : failure(
        "invalid_tag",
        "Result blob URL, SHA-256, or MIME type is invalid.",
      );
}

function parsePayload<T>(
  raw: string,
  schema: z.ZodType<T>,
): McpAppParseResult<T> {
  if (new TextEncoder().encode(raw).byteLength > MAX_MCP_APP_PAYLOAD_BYTES) {
    return failure(
      "oversized_payload",
      `MCP App payload exceeds ${MAX_MCP_APP_PAYLOAD_BYTES} bytes.`,
    );
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return failure("invalid_json", "MCP App payload is not valid JSON.");
  }

  const parsed = schema.safeParse(json);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : failure(
        "invalid_json",
        "MCP App payload does not match its expected JSON shape.",
      );
}

function parseInlineOrBlobPayload<T>(
  event: ParsedRelayEvent,
  schema: z.ZodType<T>,
): McpAppParseResult<McpAppEventPayload<T>> {
  const inline = event.content.trim();
  if (inline.length > 0) {
    const parsed = parsePayload(inline, schema);
    return parsed.ok
      ? { ok: true, value: { source: "inline", value: parsed.value } }
      : parsed;
  }

  const blob = parseResultBlob(event.tags);
  return blob.ok
    ? { ok: true, value: { source: "blob", blob: blob.value } }
    : blob;
}

/** Parse a kind-40009 MCP App widget anchor without throwing on relay input. */
export function parseMcpAppAnchor(
  input: unknown,
): McpAppParseResult<McpAppAnchor> {
  const event = parseKind(input, KIND_STREAM_MESSAGE_MCP_APP);
  if (!event.ok) return event;

  const channelId = parseRequiredTagValue(event.value.tags, "h");
  if (!channelId.ok) return channelId;
  const instance = parseRequiredTagValue(event.value.tags, "instance");
  if (!instance.ok) return instance;
  const tool = parseRequiredTagValue(event.value.tags, "tool");
  if (!tool.ok) return tool;
  const blob = parseWidgetBlob(event.value.tags);
  if (!blob.ok) return blob;
  const appTag = getSingleTag(event.value.tags, "app", 2);
  if (!appTag.ok) return appTag;
  const app = parsePayload(appTag.value[1] ?? "", anchorPayloadSchema);
  if (!app.ok) return app;

  return {
    ok: true,
    value: {
      id: event.value.id,
      pubkey: event.value.pubkey,
      createdAt: event.value.created_at,
      channelId: channelId.value,
      instance: instance.value,
      tool: tool.value,
      blob: blob.value,
      app: app.value,
      fallback: event.value.content,
    },
  };
}

/** Parse a kind-30178 latest-replaceable MCP App state event. */
export function parseMcpAppState(
  input: unknown,
): McpAppParseResult<McpAppState> {
  const event = parseKind(input, KIND_MCP_APP_STATE);
  if (!event.ok) return event;
  const instance = parseRequiredTagValue(event.value.tags, "d");
  if (!instance.ok) return instance;
  const payload = parseInlineOrBlobPayload(event.value, statePayloadSchema);
  if (!payload.ok) return payload;

  return {
    ok: true,
    value: {
      id: event.value.id,
      pubkey: event.value.pubkey,
      createdAt: event.value.created_at,
      instance: instance.value,
      payload: payload.value,
    },
  };
}

/**
 * Re-validate a state payload after its verified blob bytes have been read.
 * Inline payloads pass through the same schema in parseMcpAppState; blob
 * payloads intentionally defer this parse until after fetchMcpAppBlob has
 * checked their content address.
 */
export function parseMcpAppStatePayload(
  content: string,
): McpAppParseResult<McpAppStatePayload> {
  return parsePayload(content, statePayloadSchema);
}

/** Parse a kind-43101 MCP App action result. */
export function parseMcpAppActionResult(
  input: unknown,
): McpAppParseResult<McpAppActionResult> {
  const event = parseKind(input, KIND_MCP_APP_ACTION_RESULT);
  if (!event.ok) return event;
  const channelId = parseRequiredTagValue(event.value.tags, "h");
  if (!channelId.ok) return channelId;
  const actionId = parseRequiredTagValue(event.value.tags, "e");
  if (!actionId.ok) return actionId;
  const instance = parseRequiredTagValue(event.value.tags, "instance");
  if (!instance.ok) return instance;
  const payload = parseInlineOrBlobPayload(event.value, z.json());
  if (!payload.ok) return payload;

  return {
    ok: true,
    value: {
      id: event.value.id,
      pubkey: event.value.pubkey,
      createdAt: event.value.created_at,
      channelId: channelId.value,
      actionId: actionId.value,
      instance: instance.value,
      payload: payload.value,
    },
  };
}

/**
 * Orders replacement candidates with the relay's canonical winner first.
 * Consumers select index zero: higher created_at wins, and equal timestamps
 * resolve to the lexicographically lower event id (relay retention is DESC,
 * then id ASC).
 */
export function compareMcpAppStateLatest(
  left: Pick<McpAppState, "createdAt" | "id">,
  right: Pick<McpAppState, "createdAt" | "id">,
): number {
  if (left.createdAt !== right.createdAt)
    return right.createdAt - left.createdAt;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}
