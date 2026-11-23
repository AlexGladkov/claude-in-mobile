/**
 * REPL plugin — first non-platform first-party plugin.
 *
 * Owns a long-lived `ReplBridgeClient` that fronts the Rust supervisor
 * (cli/src/plugins/repl/bridge.rs). Tools are registered via PluginContext
 * during `init`; dispose tears down the supervisor process.
 *
 * v4.1.0 adds: mode/history on snapshot, filmstrip ring buffer, asciicast v2
 * tee, and repl_resize. apiVersion remains '1' — all additions are additive
 * with optional parameters (R10, R11, BLOCKER B).
 */

import type {
  PluginContext,
  PluginManifest,
  SourcePlugin,
  ToolDefinition,
} from "@mcp-devices/plugin-api";

import { Buffer } from "node:buffer";
import { REPL } from "../../constants/timeouts.js";
import { ReplBridgeClient } from "./client.js";
import type {
  ExpectArgs,
  ExpectOutcome,
  KeyArgs,
  KillArgs,
  KillResult,
  ResizeArgs,
  SendArgs,
  SessionInfo,
  SessionSnapshot,
  SnapshotArgs,
  SpawnArgs,
  SpawnResult,
} from "./types.js";
import { REDACTION_PATTERNS, redactCommandLine, redactScreen } from "./redaction.js";

const REPL_LIMITS = {
  sessionId: 128,
  cmd: 16 * 1024,
  cwd: 4 * 1024,
  promptRegex: 4 * 1024,
  envEntries: 64,
  envKey: 128,
  envValue: 4 * 1024,
  envBytes: 32 * 1024,
  send: 64 * 1024,
  key: 64,
  recordPath: 4 * 1024,
  spawnBytes: 64 * 1024,
} as const;

/**
 * Upper bound for one serialized snapshot. It matches the Rust raw-buffer cap
 * (256 KB), so a snapshot never dwarfs the terminal state it reports, and it
 * stays far below the MCP structured-response budget. Frames that do not fit
 * are dropped oldest-first and counted in `framesOmitted`.
 */
const SNAPSHOT_MAX_SERIALIZED_CHARS = 262_144;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SESSION_ID_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: REPL_LIMITS.sessionId,
  pattern: SESSION_ID_PATTERN.source,
} as const;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Named keys the supervisor knows (mirrors `key_bytes` in
 * cli/src/plugins/repl/supervisor.rs). Anything else must be one printable
 * character, sent as a literal keystroke.
 */
const NAMED_KEYS: ReadonlySet<string> = new Set([
  "enter", "tab", "shift-tab", "space", "backspace", "esc", "escape",
  "delete", "home", "end", "pageup", "pagedown",
  "up", "down", "left", "right",
  "ctrl-a", "ctrl-c", "ctrl-d", "ctrl-e", "ctrl-k", "ctrl-l",
  "ctrl-n", "ctrl-o", "ctrl-p", "ctrl-r", "ctrl-u", "ctrl-w", "ctrl-z",
]);

/** One printable character — a UI keystroke, not submitted prose. */
function isLiteralKey(key: string): boolean {
  const chars = Array.from(key);
  if (chars.length !== 1) return false;
  return !/[\u0000-\u001f\u007f-\u009f]/u.test(key);
}

function validateByteLength(name: string, value: unknown, maxBytes: number): number {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > maxBytes) throw new RangeError(`${name} exceeds the ${maxBytes}-byte limit`);
  return bytes;
}

function validateSessionId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !SESSION_ID_PATTERN.test(id) || id !== id.trim()) {
    throw new TypeError("session id must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}");
  }
}

function validateExpectArgs(args: ExpectArgs): void {
  validateSessionId(args.id);
  if (args.regex !== undefined) {
    validateByteLength("expect regex", args.regex, REPL_LIMITS.promptRegex);
  }
  if (
    args.idleMs !== undefined
    && (
      !Number.isSafeInteger(args.idleMs)
      || args.idleMs < 0
      || args.idleMs > REPL.EXPECT_IDLE_MAX_MS
    )
  ) {
    throw new RangeError(
      `idleMs must be an integer between 0 and ${REPL.EXPECT_IDLE_MAX_MS}`,
    );
  }
  if (
    args.timeoutMs !== undefined
    && (
      !Number.isSafeInteger(args.timeoutMs)
      || args.timeoutMs < 0
      || args.timeoutMs > REPL.EXPECT_TIMEOUT_MAX_MS
    )
  ) {
    throw new RangeError(
      `timeoutMs must be an integer between 0 and ${REPL.EXPECT_TIMEOUT_MAX_MS}`,
    );
  }
}

function validateSpawnArgs(args: SpawnArgs): void {
  validateSessionId(args.id);
  let totalBytes = Buffer.byteLength(args.id, "utf8")
    + validateByteLength("cmd", args.cmd, REPL_LIMITS.cmd);
  if (args.cwd !== undefined) {
    totalBytes += validateByteLength("cwd", args.cwd, REPL_LIMITS.cwd);
  }
  if (args.promptRegex !== undefined) {
    totalBytes += validateByteLength("promptRegex", args.promptRegex, REPL_LIMITS.promptRegex);
  }
  if (args.env !== undefined) {
    if (args.env === null || typeof args.env !== "object" || Array.isArray(args.env)) {
      throw new TypeError("env must be an object of strings");
    }
    const entries = Object.entries(args.env);
    if (entries.length > REPL_LIMITS.envEntries) {
      throw new RangeError(`env exceeds the ${REPL_LIMITS.envEntries}-entry limit`);
    }
    let envBytes = 0;
    for (const [key, value] of entries) {
      if (!ENV_KEY_PATTERN.test(key) || Buffer.byteLength(key, "utf8") > REPL_LIMITS.envKey) {
        throw new TypeError("environment variable name must be a POSIX identifier of at most 128 bytes");
      }
      envBytes += Buffer.byteLength(key, "utf8");
      envBytes += validateByteLength("environment variable value", value, REPL_LIMITS.envValue);
    }
    if (envBytes > REPL_LIMITS.envBytes) {
      throw new RangeError(`env exceeds the ${REPL_LIMITS.envBytes}-byte limit`);
    }
    totalBytes += envBytes;
  }
  if (typeof args.record === "string") {
    totalBytes += validateByteLength("record", args.record, REPL_LIMITS.recordPath);
  } else if (args.record !== undefined && typeof args.record !== "boolean") {
    throw new TypeError("record must be a boolean or string path");
  }
  if (totalBytes > REPL_LIMITS.spawnBytes) {
    throw new RangeError(`spawn arguments exceed the ${REPL_LIMITS.spawnBytes}-byte limit`);
  }
}

export const REPL_PLUGIN_MANIFEST: PluginManifest = {
  id: "repl",
  name: "REPL",
  version: "4.4.1",
  // apiVersion MUST stay '1' — kernel-wide constant PLUGIN_API_VERSION='1';
  // bumping causes ApiVersionMismatchError at registration (BLOCKER B).
  apiVersion: "1",
  capabilities: ["terminal", "input"],
  // SYNC ANCHOR: this tools array must match contract.test.ts assertion (8 tools).
  tools: [
    "repl_spawn",
    "repl_send",
    "repl_key",
    "repl_expect",
    "repl_snapshot",
    "repl_list",
    "repl_kill",
    "repl_resize",
  ],
  description:
    "Interactive REPL automation (python/node/bash/...) via PTY + vt100 emulator",
};

export interface ReplPluginOptions {
  /** Inject a bridge for testing. */
  bridge?: ReplBridgeClient;
  /** Disable secret redaction (default: enabled). */
  disableRedaction?: boolean;
}

export class ReplPlugin implements SourcePlugin {
  readonly manifest = REPL_PLUGIN_MANIFEST;
  private bridge: ReplBridgeClient;
  private readonly redact: boolean;

  constructor(opts: ReplPluginOptions = {}) {
    this.bridge = opts.bridge ?? new ReplBridgeClient();
    this.redact = !opts.disableRedaction;
  }

  init(ctx: PluginContext): void {
    for (const def of this.toolDefinitions()) {
      ctx.registerTool(def);
    }
  }

  async dispose(): Promise<void> {
    await this.bridge.dispose();
  }

  // -- Tool surface ---------------------------------------------------------

  async spawn(args: SpawnArgs): Promise<SpawnResult> {
    validateSpawnArgs(args);
    // The native supervisor owns the asciicast writer and applies the same
    // redaction before each event is persisted. TS returns only its path.
    return this.bridge.call("spawn", args);
  }

  async send(args: SendArgs): Promise<{ ok: true }> {
    validateSessionId(args.id);
    validateByteLength("text", args.text, REPL_LIMITS.send);
    return this.bridge.call("send", args);
  }

  async key(args: KeyArgs): Promise<{ ok: true }> {
    validateSessionId(args.id);
    validateByteLength("key", args.key, REPL_LIMITS.key);
    if (!NAMED_KEYS.has(args.key) && !isLiteralKey(args.key)) {
      throw new Error(
        `unknown key: ${args.key}. Pass a named key (${[...NAMED_KEYS].join(", ")}) ` +
          "or a single printable character.",
      );
    }
    return this.bridge.call("key", args);
  }

  /** Buffer added to a session's expect timeout for the bridge round-trip. */
  private static readonly EXPECT_TIMEOUT_BUFFER_MS = REPL.EXPECT_TIMEOUT_BUFFER_MS;

  async expect(args: ExpectArgs): Promise<ExpectOutcome> {
    validateExpectArgs(args);
    // The bridge request must outlive the server-side expect wait, otherwise
    // the client rejects while the supervisor is still polling. Default expect
    // timeout server-side is 5000ms (see bridge.rs / ExpectRules::defaults).
    const serverTimeout = args.timeoutMs ?? REPL.EXPECT_TIMEOUT_DEFAULT_MS;
    return this.bridge.call(
      "expect",
      args,
      serverTimeout + ReplPlugin.EXPECT_TIMEOUT_BUFFER_MS
    );
  }

  async snapshot(args: SnapshotArgs): Promise<SessionSnapshot> {
    validateSessionId(args.id);
    const snap = await this.bridge.call<SessionSnapshot>("snapshot", args);
    // Bounding is independent of redaction: a snapshot is always explicit
    // about frames it could not fit.
    return boundSnapshotFrames(this.redact ? applyRedactionToSnapshot(snap) : snap);
  }

  async list(): Promise<SessionInfo[]> {
    const sessions = await this.bridge.call<SessionInfo[]>("list");
    // `cmd` can carry inline secrets (e.g. `TOKEN=x cmd`, `mysql -psecret`),
    // so it must be redacted on this egress too — not just in snapshot().
    return this.redact
      ? sessions.map((s) => ({ ...s, cmd: redactCommandLine(s.cmd) }))
      : sessions;
  }

  async kill(args: KillArgs): Promise<KillResult> {
    validateSessionId(args.id);
    // The Rust supervisor keeps the recording and names it in the response.
    return this.bridge.call<KillResult>("kill", args);
  }

  async resize(args: ResizeArgs): Promise<{ ok: true }> {
    validateSessionId(args.id);
    return this.bridge.call("resize", args);
  }

  // -- MCP tool definitions -------------------------------------------------

  private toolDefinitions(): ToolDefinition[] {
    return [
      {
        name: "repl_spawn",
        description:
          "Start an interactive REPL or CLI process under a PTY. Returns the session id. " +
          "cmd is exec'd directly (argv split, no shell): env-var prefixes, " +
          "redirections (2>&1), pipes and globs are NOT interpreted — pass env via " +
          "the env param, or set shell:true to run cmd through /bin/sh -c. " +
          "Relative executable paths with directory components resolve from cwd. " +
          "Set record:true to tee redacted PTY output to an asciicast v2 file " +
          "(returned as castFile); pass a path string in record to override the default " +
          "temp location. The recording outlives the session: repl_kill returns its path " +
          "and does not delete it.",
        inputSchema: {
          type: "object",
          required: ["id", "cmd"],
          properties: {
            id: SESSION_ID_SCHEMA,
            cmd: { type: "string", minLength: 1, maxLength: REPL_LIMITS.cmd, description: "Command line to spawn" },
            cwd: {
              type: "string",
              maxLength: REPL_LIMITS.cwd,
              description:
                "Working directory; defaults to the MCP server's current directory. " +
                "Relative cwd values resolve from that directory.",
            },
            env: {
              type: "object",
              maxProperties: REPL_LIMITS.envEntries,
              propertyNames: { pattern: ENV_KEY_PATTERN.source },
              additionalProperties: { type: "string", maxLength: REPL_LIMITS.envValue },
            },
            cols: {
              type: "integer",
              default: 120,
              description: "PTY width (clamped 1..=1000, default 120)",
            },
            rows: {
              type: "integer",
              default: 40,
              description: "PTY height (clamped 1..=1000, default 40)",
            },
            promptRegex: { type: "string", maxLength: REPL_LIMITS.promptRegex },
            shell: {
              type: "boolean",
              default: false,
              description:
                "Run cmd via /bin/sh -c so shell syntax (env prefixes, 2>&1, pipes, globs, &&) works.",
            },
            record: {
              oneOf: [
                { type: "boolean" },
                { type: "string", maxLength: REPL_LIMITS.recordPath },
              ],
              default: false,
              description:
                "Enable asciicast v2 tee. true=auto path in temp dir; string=explicit cast file path " +
                "(must be inside the plugin temp-dir allowlist, path-traversal rejected).",
            },
          },
        },
        handler: (args) => this.spawn(args as SpawnArgs),
      },
      {
        name: "repl_send",
        description:
          "Write text to a REPL session. Appends a newline by default.",
        inputSchema: {
          type: "object",
          required: ["id", "text"],
          properties: {
            id: SESSION_ID_SCHEMA,
            text: { type: "string", maxLength: REPL_LIMITS.send },
            newline: { type: "boolean", default: true },
          },
        },
        handler: (args) => this.send(args as SendArgs),
      },
      {
        name: "repl_key",
        description:
          "Send a named key or one printable character to a session. " +
          "Named keys cover editing/navigation: enter, tab, shift-tab, space, backspace, " +
          "esc (alias escape), delete, home, end, pageup, pagedown, up, down, left, right, " +
          "ctrl-a, ctrl-c, ctrl-d, ctrl-e, ctrl-k, ctrl-l, ctrl-n, ctrl-o, ctrl-p, " +
          "ctrl-r, ctrl-u, ctrl-w, ctrl-z. " +
          "A single printable character (for example 'a' for a TUI shortcut) is sent " +
          "as a literal keystroke without submitting a line; use repl_send when you " +
          "mean to type text.",
        inputSchema: {
          type: "object",
          required: ["id", "key"],
          properties: {
            id: SESSION_ID_SCHEMA,
            key: {
              type: "string",
              maxLength: REPL_LIMITS.key,
              description:
                "Named key (enter, ctrl-c, up, …) or exactly one printable character.",
            },
          },
        },
        handler: (args) => this.key(args as KeyArgs),
      },
      {
        name: "repl_expect",
        description:
          "Block until a prompt regex matches, the session idles, the child exits, or the timeout fires.",
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: {
            id: SESSION_ID_SCHEMA,
            regex: { type: "string", maxLength: REPL_LIMITS.promptRegex },
            idleMs: {
              type: "integer",
              minimum: 0,
              maximum: REPL.EXPECT_IDLE_MAX_MS,
              default: REPL.EXPECT_IDLE_DEFAULT_MS,
            },
            timeoutMs: {
              type: "integer",
              minimum: 0,
              maximum: REPL.EXPECT_TIMEOUT_MAX_MS,
              default: REPL.EXPECT_TIMEOUT_DEFAULT_MS,
            },
          },
        },
        handler: (args) => this.expect(args as ExpectArgs),
      },
      {
        name: "repl_snapshot",
        description:
          "Read the current emulated terminal screen for a session. " +
          "All returned text surfaces are redacted for common secret patterns. " +
          "mode: 'grid' (default) returns the vt100-rendered screen. 'raw' " +
          "returns the capped PTY byte stream with ANSI/OSC controls preserved " +
          "where practical; credential matches span those controls. 'both' " +
          "returns grid and raw. history:true|N returns the last N filmstrip " +
          "frames (default 10) as frames:[{ts,grid}]; empty array when none " +
          "captured yet. The response is size-bounded: when every requested frame " +
          "would not fit, the oldest are dropped and framesOmitted reports how many.",
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: {
            id: SESSION_ID_SCHEMA,
            tail: { type: "integer", description: "Trailing lines to return" },
            mode: {
              type: "string",
              enum: ["grid", "raw", "both"],
              default: "grid",
              description:
                "Which surface to return: grid=vt100 screen (default), raw=byte stream, both=both. " +
                "Invalid values are rejected.",
            },
            history: {
              oneOf: [
                { type: "boolean" },
                { type: "integer", minimum: 1, maximum: 50 },
              ],
              default: false,
              description:
                "Return filmstrip history. true=last 10 frames; N=last N frames (clamped 1..=50=FILMSTRIP_CAP). " +
                "Returns frames:[] when no frames captured yet.",
            },
          },
        },
        handler: (args) => this.snapshot(args as SnapshotArgs),
      },
      {
        name: "repl_list",
        description: "List active REPL sessions and their statuses.",
        inputSchema: { type: "object", properties: {} },
        handler: () => this.list(),
      },
      {
        name: "repl_kill",
        description:
          "Terminate a REPL session (SIGTERM, then SIGKILL). A recording started with " +
          "repl_spawn(record:true) is kept: the response names it as castFile.",
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: { id: SESSION_ID_SCHEMA },
        },
        handler: (args) => this.kill(args as KillArgs),
      },
      {
        name: "repl_resize",
        description:
          "Resize the PTY and vt100 grid for a live session. " +
          "Applies cols/rows to BOTH the PTY master (MasterPty::resize) and the " +
          "vt100 parser (set_size) in that order so the grid stays consistent. " +
          "Subsequent repl_snapshot will report the new cols/rows. " +
          "Values are clamped to 1..=1000.",
        inputSchema: {
          type: "object",
          required: ["id", "cols", "rows"],
          properties: {
            id: SESSION_ID_SCHEMA,
            cols: {
              type: "integer",
              description: "New PTY width (1..=1000)",
            },
            rows: {
              type: "integer",
              description: "New PTY height (1..=1000)",
            },
          },
        },
        handler: (args) => this.resize(args as ResizeArgs),
      },
    ];
  }
}

// -- Defense-in-depth TS-side redaction (R2, S5, S6, S10) -------------------

/**
 * Apply redactScreen to all textual surfaces on a SessionSnapshot.
 *
 * This is defense-in-depth on top of the Rust-side redaction that runs in the
 * reader thread. The Rust layer is the primary gate for raw/cast/filmstrip
 * paths; the TS layer catches anything that slips through the wire and guards
 * the screen field that Rust already redacts (double-layer for screen).
 *
 * Surfaces covered:
 *  - snap.screen (always present)
 *  - snap.raw (present when mode:'raw'|'both')
 *  - snap.frames[*].grid (present when history truthy)
 */
function applyRedactionToSnapshot(snap: SessionSnapshot): SessionSnapshot {
  const result: SessionSnapshot = {
    ...snap,
    screen: redactScreen(snap.screen),
  };
  if (snap.raw !== undefined) {
    result.raw = redactScreen(snap.raw);
  }
  if (snap.frames !== undefined) {
    result.frames = snap.frames.map((f) => ({
      ...f,
      grid: redactScreen(f.grid),
    }));
  }
  return result;
}

/**
 * Keep the newest filmstrip frames that fit the snapshot budget and report how
 * many were dropped. Oldest-first: the most recent state is the evidence a
 * caller needs, and truncation is explicit rather than silent.
 */
function boundSnapshotFrames(snapshot: SessionSnapshot): SessionSnapshot {
  const frames = snapshot.frames;
  if (!frames || frames.length === 0) return snapshot;

  let budget = SNAPSHOT_MAX_SERIALIZED_CHARS
    - JSON.stringify({ ...snapshot, frames: [] }).length;
  const kept: typeof frames = [];
  for (let index = frames.length - 1; index >= 0; index--) {
    const frame = frames[index]!;
    const frameChars = JSON.stringify(frame).length + 1;
    if (frameChars > budget) break;
    budget -= frameChars;
    kept.unshift(frame);
  }
  if (kept.length === frames.length) return snapshot;
  return { ...snapshot, frames: kept, framesOmitted: frames.length - kept.length };
}

export function createReplPlugin(opts: ReplPluginOptions = {}): SourcePlugin {
  return new ReplPlugin(opts);
}

export { REDACTION_PATTERNS };
