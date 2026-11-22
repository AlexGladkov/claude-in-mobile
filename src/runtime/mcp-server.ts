import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { CompatibleStdioServerTransport } from "./stdio-transport.js";
import {
  registerAliases,
  registerAliasesWithDefaults,
  setToolListChangedNotifier,
  getTools,
  resolveToolCall,
} from "../tools/registry.js";
import { detectClient } from "../client-adapter.js";
import { MobileError, isRetryable, getRecoveryHints } from "../errors.js";
import { detectAntiPattern } from "../utils/anti-patterns.js";
import { sanitizeErrorMessage, sanitizeResourceUri, redactSensitiveText } from "../utils/sanitize.js";

export interface McpServerDeps {
  name: string;
  version: string;
  instructions: string;
  turboEnabled: boolean;
  handleTool: (
    name: string,
    args: Record<string, unknown>,
    depth?: number,
    signal?: AbortSignal,
  ) => Promise<unknown>;
}

export interface McpServerHandle {
  server: Server;
  start(): Promise<void>;
}

/** Deterministic MCP response bounds shared by ordinary and multi-content results. */
export const MCP_MAX_RESPONSE_TEXT_CHARS = 20_000;
export const MCP_MAX_RESPONSE_CONTENT_ITEMS = 20;
export const MCP_MAX_RESPONSE_DATA_CHARS = 1_000_000;
export const MCP_MAX_RESPONSE_CONTENT_ITEM_CHARS = MCP_MAX_RESPONSE_DATA_CHARS + 4_096;
export const MCP_MAX_RESPONSE_SERIALIZED_CHARS = 8 * 1024 * 1024;
/**
 * A successful JSON document is data, not prose: it must arrive parseable and
 * complete, so it gets a budget large enough for documented tool output (a
 * 160x48 REPL grid with ten filmstrip frames is ~80k chars) instead of the
 * prose limit. Above this size the response is replaced by a structured
 * size-limit error — never by a silently cut document.
 */
export const MCP_MAX_STRUCTURED_RESPONSE_CHARS = 1_000_000;

type McpContentBlock = {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
};

type ContentOverrides = {
  text?: string;
  resourceText?: string;
};

const MCP_MAX_RESPONSE_TYPE_CHARS = 128;
const MCP_MAX_RESPONSE_URI_CHARS = 8_192;
const MCP_MAX_RESPONSE_METADATA_CHARS = 4_096;

function asContentBlock(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const block = value as Record<string, unknown>;
  return typeof block.type === "string" ? block : undefined;
}

function projectString(value: unknown, maxChars: number): string | undefined {
  return typeof value === "string" ? value.slice(0, maxChars) : undefined;
}

function projectTextString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return sanitizeErrorMessage(value).slice(0, maxChars);
}

/** The document unchanged when `text` is one complete JSON object or array. */
function jsonDocumentText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    return undefined;
  }
}

/** Structured replacement for a successful JSON response that exceeds the data budget. */
export function structuredSizeLimitError(actualChars?: number): string {
  const error: Record<string, unknown> = {
    code: "RESPONSE_TOO_LARGE",
    message:
      `The successful response exceeds the ` +
      `${MCP_MAX_STRUCTURED_RESPONSE_CHARS}-character limit for JSON results.`,
    limit_chars: MCP_MAX_STRUCTURED_RESPONSE_CHARS,
    hint: "Request less data (fewer frames or items, a narrower range, a smaller grid) and retry.",
  };
  if (actualChars !== undefined && actualChars > 0) error.at_least_chars = actualChars;
  return JSON.stringify({ error });
}

/** True when `text` is the size-limit envelope produced by structuredSizeLimitError. */
export function isStructuredSizeLimitPayload(text: string): boolean {
  const document = jsonDocumentText(text);
  if (document === undefined) return false;
  try {
    const parsed = JSON.parse(document) as { error?: { code?: unknown } };
    return parsed.error?.code === "RESPONSE_TOO_LARGE";
  } catch {
    return false;
  }
}

/** Room left for a JSON document of `length` chars inside the structured budget. */
function fitsStructuredBudget(usedChars: number, length: number): boolean {
  return usedChars + length <= MCP_MAX_STRUCTURED_RESPONSE_CHARS;
}

function truncateAggregateText(value: string, available: number): string {
  if (available <= 0) return "";
  if (value.length <= available) return value;

  const marker = `\n\n[truncated, ${value.length - available} chars remaining]`;
  if (marker.length >= available) return marker.slice(0, available);
  return value.slice(0, available - marker.length) + marker;
}

function serializedLength(value: unknown): number | undefined {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : serialized.length;
  } catch {
    return undefined;
  }
}

type FallbackProjection =
  | { supported: true; value: unknown }
  | { supported: false };

type FallbackProjectionState = {
  nodes: number;
  chars: number;
  tooLarge: boolean;
  ancestors: WeakSet<object>;
};

const MCP_MAX_FALLBACK_DEPTH = 6;
const MCP_MAX_FALLBACK_NODES = 4_096;
// FILMSTRIP_CAP is 50 frames; the projection must not drop a documented
// filmstrip just because it is wider than a typical result object.
const MCP_MAX_FALLBACK_ENTRIES = 64;
const MCP_MAX_FALLBACK_KEY_CHARS = 128;
const MCP_SENSITIVE_FALLBACK_KEY_RE =
  /(?:password|passwd|secret|token|api[_-]?key|client[_-]?secret|authorization|credential|private[_-]?key|(?:^|[_-])(?:pin|otp)(?:$|[_-]|code|value|number)|one[_-]?time[_-]?code|verification[_-]?code|security[_-]?code|cvv|cvc|credit[_-]?card[_-]?(?:number|code)|card[_-]?number|^key$)/iu;

function projectMcpFallbackValue(
  value: unknown,
  depth: number,
  state: FallbackProjectionState,
): FallbackProjection {
  if (state.nodes >= MCP_MAX_FALLBACK_NODES) return { supported: false };
  state.nodes++;

  if (value === undefined) return { supported: true, value: undefined };
  if (value === null || typeof value === "boolean") {
    return { supported: true, value };
  }
  if (typeof value === "string") {
    // No per-string cut: a structured value either arrives whole or the whole
    // document is reported as too large. Cutting one field silently turns a
    // successful snapshot into unusable data (issue #75).
    const remaining = MCP_MAX_STRUCTURED_RESPONSE_CHARS - state.chars;
    if (value.length > remaining) {
      state.tooLarge = true;
      return { supported: false };
    }
    state.chars += value.length;
    return { supported: true, value };
  }
  if (typeof value === "number") {
    state.chars += 8;
    return { supported: true, value: Number.isFinite(value) ? value : null };
  }
  if (typeof value !== "object") return { supported: false };
  if (state.ancestors.has(value)) {
    return { supported: true, value: "[Circular]" };
  }
  if (depth >= MCP_MAX_FALLBACK_DEPTH) {
    return { supported: true, value: "[Depth limit]" };
  }

  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const projected: unknown[] = [];
      const length = Math.min(value.length, MCP_MAX_FALLBACK_ENTRIES);
      for (let index = 0; index < length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !("value" in descriptor)) {
          projected.push(null);
          continue;
        }
        const child = projectMcpFallbackValue(descriptor.value, depth + 1, state);
        if (state.tooLarge) return { supported: false };
        projected.push(child.supported ? child.value : null);
      }
      return { supported: true, value: projected };
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return { supported: false };
    }

    const projected: Record<string, unknown> = Object.create(null);
    let examined = 0;
    for (const key in value) {
      if (examined >= MCP_MAX_FALLBACK_ENTRIES) break;
      examined++;
      if (!Object.hasOwn(value, key) || key === "toJSON") continue;
      const safeKey = key.slice(0, MCP_MAX_FALLBACK_KEY_CHARS);
      if (MCP_SENSITIVE_FALLBACK_KEY_RE.test(key)) {
        projected[safeKey] = "[REDACTED]";
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor)) continue;
      const child = projectMcpFallbackValue(descriptor.value, depth + 1, state);
      if (state.tooLarge) return { supported: false };
      if (child.supported) projected[safeKey] = child.value;
    }
    return { supported: true, value: projected };
  } catch {
    return { supported: false };
  } finally {
    state.ancestors.delete(value);
  }
}

function summarizeMcpFallbackResult(value: unknown): string | undefined {
  const state: FallbackProjectionState = {
    nodes: 0,
    chars: 0,
    tooLarge: false,
    ancestors: new WeakSet<object>(),
  };
  const projection = projectMcpFallbackValue(value, 0, state);
  if (!projection.supported) {
    // Report the budget breach as a parseable document instead of dropping the
    // result or handing back a cut one.
    if (state.tooLarge) return structuredSizeLimitError(state.chars);
    return "[structured result omitted]";
  }
  try {
    const serialized = JSON.stringify(projection.value);
    return serialized === undefined ? undefined : serialized;
  } catch {
    return "[structured result omitted]";
  }
}

function isValidBase64(value: string): boolean {
  return value.length % 4 === 0
    && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value);
}

function boundContentBlock(
  raw: Record<string, unknown>,
  overrides: ContentOverrides = {},
): McpContentBlock | undefined {
  const type = projectTextString(raw.type, MCP_MAX_RESPONSE_TYPE_CHARS);
  if (!type) return undefined;

  if (type === "text") {
    // Callers pass an already budgeted `overrides.text`; the fallback slice
    // only bounds blocks that bypass the aggregate budget.
    const text = (overrides.text ?? (
      typeof raw.text === "string" ? sanitizeErrorMessage(raw.text) : ""
    )).slice(0, MCP_MAX_STRUCTURED_RESPONSE_CHARS);
    return { type, text };
  }

  if (type === "image" || type === "audio") {
    const data = projectString(raw.data, MCP_MAX_RESPONSE_DATA_CHARS);
    const mimeType = projectTextString(raw.mimeType, 256);
    if (data === undefined || mimeType === undefined || !isValidBase64(data)) return undefined;
    return { type, data, mimeType };
  }

  if (type === "resource") {
    const rawResource = raw.resource;
    if (typeof rawResource !== "object" || rawResource === null || Array.isArray(rawResource)) {
      return undefined;
    }
    const resourceRecord = rawResource as Record<string, unknown>;
    const resource: Record<string, unknown> = {};
    const uri = sanitizeResourceUri(resourceRecord.uri, MCP_MAX_RESPONSE_URI_CHARS);
    const mimeType = projectTextString(resourceRecord.mimeType, 256);
    const rawText = resourceRecord.text;
    const resourceText = overrides.resourceText ?? (
      typeof rawText === "string" ? sanitizeErrorMessage(rawText) : undefined
    );
    const rawBlob = projectString(resourceRecord.blob, MCP_MAX_RESPONSE_DATA_CHARS);
    const blob = rawBlob !== undefined && isValidBase64(rawBlob) ? rawBlob : undefined;
    if (uri === undefined || (resourceText === undefined && blob === undefined)) {
      return undefined;
    }
    resource.uri = uri;
    if (mimeType !== undefined) resource.mimeType = mimeType;
    if (resourceText !== undefined) {
      resource.text = resourceText.slice(0, MCP_MAX_RESPONSE_DATA_CHARS);
    }
    if (blob !== undefined) resource.blob = blob;
    return { type, resource };
  }

  if (type === "resource_link") {
    const uri = sanitizeResourceUri(raw.uri, MCP_MAX_RESPONSE_URI_CHARS);
    const name = projectTextString(raw.name, MCP_MAX_RESPONSE_METADATA_CHARS);
    if (uri === undefined || name === undefined) return undefined;
    const projected: McpContentBlock = { type, uri, name };
    const description = projectTextString(raw.description, MCP_MAX_RESPONSE_METADATA_CHARS);
    const mimeType = projectTextString(raw.mimeType, 256);
    if (description !== undefined) projected.description = description;
    if (mimeType !== undefined) projected.mimeType = mimeType;
    return projected;
  }


  // Unknown content types retain only a bounded discriminator. Arbitrary
  // metadata is intentionally not copied into the MCP response.
  return { type };
}

/**
 * Sanitize every text content block while enforcing aggregate text, item-count,
 * media-data, serialized-item, and total serialized-content bounds. Nested
 * resource text participates in the same text budget; non-text MCP content is
 * preserved when it remains within the deterministic limits.
 */
export function sanitizeMcpContent(
  blocks: readonly unknown[],
  moduleNotice = "",
): McpContentBlock[] {
  return sanitizeMcpContentResult(blocks, moduleNotice).content;
}

/** `sanitizeMcpContent` plus whether a payload was replaced by a size-limit error. */
export function sanitizeMcpContentResult(
  blocks: readonly unknown[],
  moduleNotice = "",
): { content: McpContentBlock[]; sizeLimited: boolean } {
  const content: McpContentBlock[] = [];
  const safeNotice = moduleNotice ? sanitizeErrorMessage(moduleNotice) : "";
  let textChars = 0;
  let structuredChars = 0;
  let serializedChars = 2; // JSON array brackets
  let sawTextBlock = false;
  let sizeLimited = false;

  const appendBlock = (block: McpContentBlock): boolean => {
    const blockChars = serializedLength(block);
    if (blockChars === undefined) return false;
    const separatorChars = content.length > 0 ? 1 : 0;
    if (
      serializedChars + separatorChars + blockChars
      > MCP_MAX_RESPONSE_SERIALIZED_CHARS
    ) {
      return false;
    }
    content.push(block);
    serializedChars += separatorChars + blockChars;
    return true;
  };

  /** Append the auto-enable notice as its own block, so a JSON payload stays parseable. */
  const appendNotice = (): void => {
    if (!safeNotice) return;
    if (appendBlock({ type: "text", text: safeNotice })) textChars += safeNotice.length;
  };

  for (let index = 0; index < blocks.length && index < MCP_MAX_RESPONSE_CONTENT_ITEMS; index++) {
    const candidate = blocks[index];
    const block = asContentBlock(candidate);
    if (!block) continue;

    if (block.type === "text") {
      const rawText = typeof block.text === "string" ? block.text : "";
      const prefix = !sawTextBlock ? safeNotice : "";
      const document = jsonDocumentText(rawText);
      sawTextBlock = true;

      // A complete JSON document is data: it keeps its own budget, arrives
      // parseable, and never has the notice glued into it.
      if (document !== undefined) {
        if (prefix) appendNotice();
        const fits = fitsStructuredBudget(structuredChars, document.length);
        const text = fits
          ? redactSensitiveText(document, MCP_MAX_STRUCTURED_RESPONSE_CHARS)
          : structuredSizeLimitError(document.length);
        if (!fits) sizeLimited = true;
        const bounded = boundContentBlock(block, { text });
        if (bounded && appendBlock(bounded)) {
          if (fits) structuredChars += text.length;
          else textChars += text.length;
        }
        continue;
      }

      const text = truncateAggregateText(
        prefix + redactSensitiveText(rawText),
        MCP_MAX_RESPONSE_TEXT_CHARS - textChars,
      );
      if (text.length === 0 && textChars >= MCP_MAX_RESPONSE_TEXT_CHARS) continue;
      const bounded = boundContentBlock(block, { text });
      if (bounded && appendBlock(bounded)) textChars += text.length;
      continue;
    }

    const overrides: ContentOverrides = {};
    let nestedTextChars = 0;
    const rawResource = block.resource;
    if (block.type === "resource" && typeof rawResource === "object"
        && rawResource !== null && !Array.isArray(rawResource)) {
      const rawResourceText = (rawResource as Record<string, unknown>).text;
      if (typeof rawResourceText === "string") {
        const text = truncateAggregateText(
          redactSensitiveText(rawResourceText),
          MCP_MAX_RESPONSE_TEXT_CHARS - textChars,
        );
        overrides.resourceText = text;
        nestedTextChars = text.length;
      }
    }

    const bounded = boundContentBlock(block, overrides);
    if (bounded && appendBlock(bounded)) textChars += nestedTextChars;
  }

  if (safeNotice && !sawTextBlock && content.length < MCP_MAX_RESPONSE_CONTENT_ITEMS) {
    const text = truncateAggregateText(
      safeNotice,
      MCP_MAX_RESPONSE_TEXT_CHARS - textChars,
    );
    if (text) {
      const noticeBlock: McpContentBlock = { type: "text", text };
      const noticeChars = serializedLength(noticeBlock);
      const separatorChars = content.length > 0 ? 1 : 0;
      if (
        noticeChars !== undefined
        && serializedChars + separatorChars + noticeChars
          <= MCP_MAX_RESPONSE_SERIALIZED_CHARS
      ) {
        content.unshift(noticeBlock);
        serializedChars += separatorChars + noticeChars;
      }
    }
  }

  return { content: content.slice(0, MCP_MAX_RESPONSE_CONTENT_ITEMS), sizeLimited };
}

/**
 * Create an MCP server pre-wired with:
 *  - ListTools / CallTool handlers
 *  - tool-list-changed notifier hooked into the registry
 *  - client detection on `oninitialized` (adds per-client aliases)
 *
 * The server is returned along with a `start()` helper that opens a stdio
 * transport. Lifecycle (signal handlers, kernel.disposeAll) stays in the
 * caller so the server module is pure plumbing.
 */
export function createMcpServer(deps: McpServerDeps): McpServerHandle {
  const { name, version, instructions, turboEnabled, handleTool } = deps;

  const server = new Server(
    { name, version },
    {
      capabilities: { tools: { listChanged: true } },
      instructions,
    },
  );

  // Wire up tool list change notifications
  setToolListChangedNotifier(() => {
    server.notification({ method: "notifications/tools/list_changed" }).catch(() => {});
  });

  // Detect client after MCP handshake and apply per-client adaptations
  server.oninitialized = () => {
    const clientInfo = server.getClientVersion();
    const adapter = detectClient(clientInfo);
    console.error(`Client detected: ${adapter.clientType} (${adapter.clientName} v${adapter.clientVersion})`);

    const aliasesWithDefaults = adapter.getAliasesWithDefaults();
    if (Object.keys(aliasesWithDefaults).length > 0) {
      registerAliasesWithDefaults(aliasesWithDefaults);
      console.error(`Registered ${Object.keys(aliasesWithDefaults).length} aliases with defaults for ${adapter.clientType}`);
    }

    const additionalAliases = adapter.getAdditionalAliases();
    if (Object.keys(additionalAliases).length > 0) {
      registerAliases(additionalAliases);
      console.error(`Registered ${Object.keys(additionalAliases).length} additional aliases for ${adapter.clientType}`);
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: getTools() };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name: toolName, arguments: args } = request.params;

    try {
      // Pre-resolve to detect auto-enabled modules (resolveToolCall is idempotent for auto-enable:
      // once unhidden, a second call returns autoEnabled: null)
      const preResolve = resolveToolCall(toolName, args ?? {});
      const autoEnabledModule = preResolve?.autoEnabled ?? null;

      const result = await handleTool(toolName, args ?? {}, undefined, extra.signal);

      const resultRecord =
        typeof result === "object" && result !== null
          ? result as Record<string, unknown>
          : undefined;
      const moduleNotice = autoEnabledModule
        ? `[Module "${autoEnabledModule}" auto-enabled]\n`
        : "";
      const handlerIsError = resultRecord?.isError === true;

      // Multi-content response (turbo mode: array of text/image blocks).
      // Every text block shares one aggregate budget, while media and unrelated
      // MCP content are retained only within deterministic item/data bounds.
      if (resultRecord && Array.isArray(resultRecord.content)) {
        const { content, sizeLimited } = sanitizeMcpContentResult(resultRecord.content, moduleNotice);
        return {
          content,
          ...(handlerIsError || sizeLimited ? { isError: true } : {}),
        };
      }

      // Image response (optionally with text).
      if (
        resultRecord
        && typeof resultRecord.image === "object"
        && resultRecord.image !== null
        && !Array.isArray(resultRecord.image)
      ) {
        const image = resultRecord.image as Record<string, unknown>;
        const contentBlocks: unknown[] = [];
        if (typeof image.data === "string" && typeof image.mimeType === "string") {
          contentBlocks.push({
            type: "image",
            data: image.data,
            mimeType: image.mimeType,
          });
        }
        const rawText = typeof resultRecord.text === "string" ? resultRecord.text : "";
        if (moduleNotice) contentBlocks.push({ type: "text", text: moduleNotice });
        if (rawText) contentBlocks.push({ type: "text", text: rawText });
        const { content, sizeLimited } = sanitizeMcpContentResult(contentBlocks);
        return {
          content,
          ...(handlerIsError || sizeLimited ? { isError: true } : {}),
        };
      }

      const fallbackText = resultRecord && typeof resultRecord.text === "string"
        ? resultRecord.text
        : summarizeMcpFallbackResult(result);

      // Anti-pattern detection (only at top level, not on errors; skipped in turbo — flow manages feedback)
      const hint = turboEnabled ? null : detectAntiPattern();
      const hintBlock = hint ? `[HINT: ${hint}]` : "";

      // A successful JSON result is data, not prose: deliver the whole document
      // within the structured budget, or a parseable size-limit error above it.
      // Nothing is ever appended into the document's own text block.
      const document = typeof fallbackText === "string"
        ? jsonDocumentText(fallbackText)
        : undefined;
      if (document !== undefined) {
        const generated = isStructuredSizeLimitPayload(document);
        const oversized = !generated && document.length > MCP_MAX_STRUCTURED_RESPONSE_CHARS;
        // Never re-redact our own envelope: the redaction rules rewrite
        // `"code": "..."`, which would erase the marker the caller needs.
        const text = generated
          ? document
          : oversized
            ? structuredSizeLimitError(document.length)
            : redactSensitiveText(document, MCP_MAX_STRUCTURED_RESPONSE_CHARS);
        const content: McpContentBlock[] = [];
        if (moduleNotice) content.push({ type: "text", text: sanitizeErrorMessage(moduleNotice) });
        content.push({ type: "text", text });
        if (hintBlock) content.push({ type: "text", text: hintBlock });
        return {
          content,
          ...(handlerIsError || generated || oversized ? { isError: true } : {}),
        };
      }

      let text = redactSensitiveText(fallbackText);

      // Global safety net: truncate oversized prose responses.
      if (text.length > MCP_MAX_RESPONSE_TEXT_CHARS) {
        const remaining = text.length - MCP_MAX_RESPONSE_TEXT_CHARS;
        text = text.slice(0, MCP_MAX_RESPONSE_TEXT_CHARS) + `\n\n[truncated, ${remaining} chars remaining]`;
      }

      return {
        content: [
          {
            type: "text",
            text: redactSensitiveText(moduleNotice + text + hintBlock),
          },
        ],
        ...(handlerIsError ? { isError: true } : {}),
      };
    } catch (error: unknown) {
      const code = error instanceof MobileError ? error.code : "UNKNOWN";
      const message = sanitizeErrorMessage(
        error instanceof Error ? error.message : String(error),
      ).slice(0, 4_000);
      const retryHint = isRetryable(error) ? "\nRetry: yes" : "";
      const recoveryHints = getRecoveryHints(error);
      const recoveryBlock = recoveryHints.length > 0
        ? `\n[RECOVERY: ${JSON.stringify(recoveryHints)}]`
        : "";
      const retryInfo = error instanceof MobileError && error.retryInfo
        ? `\n${sanitizeErrorMessage(error.retryInfo).slice(0, 1_000)}`
        : "";
      return {
        content: [
          {
            type: "text",
            text: sanitizeErrorMessage(
              `[${code}] ${message}${retryHint}${retryInfo}${recoveryBlock}`,
            ).slice(0, 4_000),
          },
        ],
        isError: true,
      };
    }
  });

  async function start(): Promise<void> {
    const transport = new CompatibleStdioServerTransport();
    await server.connect(transport);
    console.error("Claude Mobile MCP server running (Android + iOS + Desktop + Aurora + HarmonyOS + Browser)");
  }

  return { server, start };
}
