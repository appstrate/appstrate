// SPDX-License-Identifier: Apache-2.0

/**
 * SubprocessTransport — spawn a third-party MCP server as a child process
 * and speak newline-delimited JSON-RPC over its stdio.
 *
 * Why a hand-rolled transport rather than the SDK's `StdioClientTransport`:
 *   - We need explicit control over stderr capture (each line goes to
 *     the caller's `onStderrLine`).
 *   - We harden against the documented MCP CVEs: per-line size cap,
 *     per-line rate cap, strict UTF-8, environment hygiene (see
 *     {@link SubprocessTransport.buildEnv} — an allowlist on what we
 *     HAND the child, not a boundary), abort-on-cancel, output-rate
 *     limits.
 *   - We control spawn options (cgroup-friendly resource limits, env
 *     allowlist, ulimits) without monkey-patching the SDK.
 *
 * Spec compliance: this transport implements the SDK's {@link Transport}
 * interface verbatim — it can be passed to `client.connect(transport)`
 * exactly like `StdioClientTransport`.
 *
 * Runtime: this implementation uses `Bun.spawn`, matching the
 * Bun-everywhere repo standard. Bun.spawn returns a Subprocess with
 * `stdout` / `stderr` exposed as `ReadableStream<Uint8Array>` and
 * `stdin` as a `FileSink`; we drive each via async iteration.
 *
 * What it does NOT do (deferred to deployment-side hardening):
 *   - cgroup attachment (Linux-only, requires the runtime to be built
 *     into a container image with cgroup tooling). The transport
 *     surfaces resource-limit hooks; the runtime adapter wires them.
 *   - gVisor / Firecracker isolation. Those are tenant-policy decisions,
 *     not per-server transport concerns.
 *   - Seccomp profile. Also deployment-side.
 *   - Credential isolation from the spawned server. The child runs on
 *     the parent's uid, so it can read the parent's environment and
 *     memory regardless of what this transport passes it. Confinement
 *     is the spawner's job (container, microVM + separate uid, or a
 *     refusal to spawn — see
 *     `sandbox/sidecar/integration-runtime-adapter-process.ts`).
 *
 * These are layered defences applied above this transport, not inside
 * it. The transport handles framing, capture, and lifecycle — the
 * boring-but-correct part.
 */

import type {
  Transport,
  TransportSendOptions,
} from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** Per-line cap on stdout — 1MB matches the MCP request body cap. */
const DEFAULT_MAX_LINE_BYTES = 1 * 1024 * 1024;
/** Per-second cap on incoming lines — runaway server gets killed. */
const DEFAULT_MAX_LINES_PER_SEC = 1000;
/** Per-second cap on stderr bytes — prevents stderr-flood DoS. */
const DEFAULT_MAX_STDERR_BPS = 1 * 1024 * 1024;

/** Allowlist passed via env scrubbing — keep minimal. */
const DEFAULT_ENV_PASSTHROUGH = ["PATH", "HOME", "LANG", "LC_ALL"] as const;

export interface SubprocessTransportOptions {
  /** Executable name or absolute path. */
  command: string;
  /** Arguments to pass to the executable. */
  args?: string[];
  /** Working directory. Defaults to a fresh tmp dir per spawn (caller-provided). */
  cwd?: string;
  /**
   * Environment variables to pass through unchanged from the parent
   * process (e.g. `PATH`). Adds to the {@link DEFAULT_ENV_PASSTHROUGH}
   * set. `RUN_TOKEN`, `PLATFORM_API_URL`, etc. are never handed over
   * unless a caller explicitly lists them here — which keeps them out
   * of the child's own env, not out of its reach ({@link
   * SubprocessTransport.buildEnv} says why).
   */
  envPassthrough?: ReadonlyArray<string>;
  /** Extra env variables to inject — e.g. `NOTION_TOKEN`. */
  env?: Record<string, string>;
  /** Stderr line listener — called once per UTF-8-validated line. */
  onStderrLine?: (line: string) => void;
  /** Per-line cap on stdout. Defaults to {@link DEFAULT_MAX_LINE_BYTES}. */
  maxLineBytes?: number;
  /** Per-second cap on stdout lines. */
  maxLinesPerSec?: number;
  /** Per-second cap on stderr bytes. */
  maxStderrBps?: number;
  /** SIGTERM grace period before SIGKILL on close(). Defaults to 10s
   * (aligned with MCP integration spec §5.4.2 — third-party MCP servers
   * may need a graceful flush of in-flight uploads, response buffers, or
   * upstream connection teardown that 1s does not cover). */
  killTimeoutMs?: number;
}

/**
 * Token-bucket rate limiter. Tracks `n` events per `windowMs`; when
 * the bucket is full, additional events return `false`.
 */
class RateLimiter {
  private readonly capacity: number;
  private readonly windowMs: number;
  private events: number[] = [];

  constructor(capacity: number, windowMs: number) {
    this.capacity = capacity;
    this.windowMs = windowMs;
  }

  allow(weight = 1): boolean {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    while (this.events.length > 0 && this.events[0]! < cutoff) this.events.shift();
    if (this.events.length + weight > this.capacity) return false;
    for (let i = 0; i < weight; i += 1) this.events.push(now);
    return true;
  }
}

class SubprocessTransportError extends Error {
  override readonly name = "SubprocessTransportError";
}

/** Characters kept from each end of a line over the cap, to find the request it answers. */
const OVERSIZED_EDGE_CHARS = 256;

/**
 * The id of the request a line over the cap answers, read from its edges only when it is the
 * top-level object's: its first member (`{"id":` or `{"jsonrpc":"2.0","id":`) or its last
 * (`"id":7}` closing the line; a nested object would close with `}}`). Integer ids only, which
 * is what this client sends. `undefined` when neither edge states one.
 */
function oversizedLineId(head: string, tail: string): number | undefined {
  const match =
    /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*(-?\d{1,16})\s*[,}]/.exec(head) ??
    /"id"\s*:\s*(-?\d{1,16})\s*\}\s*$/.exec(tail);
  if (!match) return undefined;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : undefined;
}

/** Minimal shape of `Bun.spawn` we rely on — typed locally so the file
 * compiles outside `tsconfig.types: ["bun-types"]` consumers. */
interface BunSubprocessLike {
  readonly stdin: { write(data: string | Uint8Array): number; end(): void };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly killed: boolean;
  kill(signal?: number | string): void;
}

/**
 * Stdio-based MCP transport. Spawn the subprocess at `start()`,
 * forward each stdout JSON-RPC line as a parsed message via
 * `onmessage`, capture stderr separately, and tear everything down on
 * `close()`.
 */
export class SubprocessTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private readonly options: SubprocessTransportOptions;
  private child?: BunSubprocessLike;
  private stdoutBuffer = "";
  /** The start, and the latest end, of a line over the cap being skipped until its newline. */
  private oversized: { head: string; tail: string } | null = null;
  private stderrBuffer = "";
  private readonly stdoutLimiter: RateLimiter;
  private readonly stderrLimiter: RateLimiter;
  private closed = false;

  constructor(options: SubprocessTransportOptions) {
    this.options = options;
    this.stdoutLimiter = new RateLimiter(options.maxLinesPerSec ?? DEFAULT_MAX_LINES_PER_SEC, 1000);
    this.stderrLimiter = new RateLimiter(options.maxStderrBps ?? DEFAULT_MAX_STDERR_BPS, 1000);
  }

  /**
   * Build the env passed to the subprocess. Starts empty, layers in the
   * passthrough allowlist (only those values actually present on the
   * parent), then merges in `options.env`. Anything outside the
   * allowlist is dropped.
   *
   * This is HYGIENE, not an isolation boundary, and the distinction is
   * load-bearing. The spawned server is a same-uid child: on Linux it
   * reads the parent's entire environment from `/proc/<ppid>/environ`
   * in one open(), and a same-uid debugger attach is the equivalent
   * elsewhere. The allowlist is not the credential isolation invariant
   * (I3) in concrete form, and no portable primitive reachable from Bun
   * would make it one:
   * `Bun.spawn` exposes no `uid`/`gid` option at all (passing one
   * neither errors nor takes effect), and user namespaces /
   * `PR_SET_DUMPABLE` / `hidepid` / landlock / seccomp are Linux-only
   * and unreachable from here. A mitigation that no-ops on the dev
   * platform would be a false assurance, not a boundary.
   *
   * What the allowlist does buy: a var added to the parent's
   * environment does not silently reach every spawned server, so it
   * stays out of the child's own `env` dump, its crash reports, and
   * whatever it forwards upstream. What actually confines a runner is
   * the layer that spawned it — a container (sidecar docker adapter),
   * a microVM plus a separate uid (Firecracker), or the process
   * adapter refusing to spawn without a privilege-dropping wrapper.
   */
  private buildEnv(): Record<string, string> {
    const allow = new Set<string>([
      ...DEFAULT_ENV_PASSTHROUGH,
      ...(this.options.envPassthrough ?? []),
    ]);
    const out: Record<string, string> = {};
    for (const name of allow) {
      const v = process.env[name];
      if (typeof v === "string" && v.length > 0) out[name] = v;
    }
    if (this.options.env) {
      for (const [k, v] of Object.entries(this.options.env)) {
        if (typeof v === "string") out[k] = v;
      }
    }
    return out;
  }

  async start(): Promise<void> {
    if (this.child) {
      throw new SubprocessTransportError("Transport already started");
    }
    // Bun.spawn signature — typed via globalThis to avoid pulling in
    // bun-types as a hard import dep for downstream consumers.
    const bunSpawn = (
      globalThis as unknown as {
        Bun?: {
          spawn: (
            cmd: string[],
            opts: {
              stdin: "pipe";
              stdout: "pipe";
              stderr: "pipe";
              cwd?: string;
              env: Record<string, string>;
              onExit?: (
                _proc: BunSubprocessLike,
                exitCode: number | null,
                signalCode: number | null,
                error: Error | null,
              ) => void;
            },
          ) => BunSubprocessLike;
        };
      }
    ).Bun?.spawn;
    if (!bunSpawn) {
      throw new SubprocessTransportError(
        "Bun.spawn is not available — SubprocessTransport requires the Bun runtime",
      );
    }
    const child = bunSpawn([this.options.command, ...(this.options.args ?? [])], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      env: this.buildEnv(),
      onExit: (_proc, exitCode, signalCode, error) => {
        if (this.closed) return;
        this.closed = true;
        if (error) {
          this.onerror?.(error);
        } else {
          const reason =
            exitCode !== null
              ? `subprocess exited with code ${exitCode}`
              : `subprocess killed by signal ${signalCode}`;
          this.onerror?.(new SubprocessTransportError(reason));
        }
        this.onclose?.();
      },
    });
    this.child = child;

    // Drive stdout / stderr async — the read loops resolve when the
    // streams close (which happens when the subprocess exits).
    void this.readStream(child.stdout, (chunk) => this.handleStdout(chunk));
    void this.readStream(child.stderr, (chunk) => this.handleStderr(chunk));

    // The SDK protocol layer awaits start() — we resolve immediately.
    // First message arrives via onmessage when the subprocess emits.
  }

  private async readStream(
    stream: ReadableStream<Uint8Array>,
    onChunk: (chunk: string) => void,
  ): Promise<void> {
    // Strict UTF-8 (`fatal: true`): an invalid byte sequence throws instead of
    // being silently substituted with U+FFFD. A non-fatal decoder would let a
    // malformed/hostile server stream feed replacement characters straight into
    // the JSON-RPC line parser; strict decoding surfaces it as a transport
    // error and tears the subprocess down (the "strict UTF-8" guarantee in the
    // header comment).
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const reader = stream.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          if (!this.decodeInto(decoder, value, onChunk)) return;
        }
      }
      // Final flush — a stream that ended mid-codepoint is truncated UTF-8, so
      // the fatal decoder throws here too (caught and surfaced by decodeInto).
      this.decodeInto(decoder, undefined, onChunk);
    } catch {
      // Reader was cancelled or the subprocess crashed mid-stream;
      // the onExit handler is the source of truth for closure.
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Decode one chunk (or flush, when `value` is undefined) with the strict
   * decoder. On an invalid-UTF-8 throw, surface a transport error and close —
   * returning `false` so the read loop stops. Returns `true` on success.
   */
  private decodeInto(
    decoder: TextDecoder,
    value: Uint8Array | undefined,
    onChunk: (chunk: string) => void,
  ): boolean {
    let text: string;
    try {
      text = value ? decoder.decode(value, { stream: true }) : decoder.decode();
    } catch (err) {
      this.onerror?.(
        new SubprocessTransportError(
          `invalid UTF-8 in subprocess output — ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      void this.close();
      return false;
    }
    if (text.length > 0) onChunk(text);
    return true;
  }

  private handleStdout(chunk: string): void {
    // The cap is a UTF-8 BYTE budget; `String.length` counts UTF-16 code
    // units, so measuring `.length` lets a line of multibyte characters carry
    // up to ~4× the intended bytes past the guard. Measure bytes on both the
    // extracted complete line and the un-terminated residual.
    const lineCap = this.options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    if (this.oversized) {
      // The rest of a line over the cap: skipped to its newline, its end kept.
      const newlineIdx = chunk.indexOf("\n");
      const skipped = newlineIdx === -1 ? chunk : chunk.slice(0, newlineIdx);
      this.oversized.tail = (this.oversized.tail + skipped).slice(-OVERSIZED_EDGE_CHARS);
      if (newlineIdx === -1) return;
      const { head, tail } = this.oversized;
      this.oversized = null;
      this.refuseOversized(head, tail, lineCap);
      chunk = chunk.slice(newlineIdx + 1);
    }
    this.stdoutBuffer += chunk;
    while (true) {
      const newlineIdx = this.stdoutBuffer.indexOf("\n");
      if (newlineIdx === -1) break;
      const line = this.stdoutBuffer.slice(0, newlineIdx);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      // A fully-newline-terminated giant line bypasses the trailing-buffer guard.
      // Refuse any line over the byte cap before it reaches JSON.parse.
      if (this.byteLength(line) > lineCap) {
        this.refuseOversized(
          line.slice(0, OVERSIZED_EDGE_CHARS),
          line.slice(-OVERSIZED_EDGE_CHARS),
          lineCap,
        );
        continue;
      }
      this.dispatchLine(line);
    }
    // Per-line size guard: a half line above the cap is skipped to its newline.
    if (this.byteLength(this.stdoutBuffer) > lineCap) {
      this.oversized = {
        head: this.stdoutBuffer.slice(0, OVERSIZED_EDGE_CHARS),
        tail: this.stdoutBuffer.slice(-OVERSIZED_EDGE_CHARS),
      };
      this.stdoutBuffer = "";
    }
  }

  /**
   * A line over the cap is never parsed. When it answers one of this client's requests, that
   * request gets an error answer at once rather than waiting for one that will never come.
   */
  private refuseOversized(head: string, tail: string, lineCap: number): void {
    this.onerror?.(new SubprocessTransportError(`stdout line exceeds ${lineCap} bytes — dropped`));
    const id = oversizedLineId(head, tail);
    if (id === undefined) return;
    this.onmessage?.({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: `The server's answer exceeds the ${lineCap}-byte message cap`,
      },
    } as JSONRPCMessage);
  }

  /** UTF-8 byte length of a string (line/buffer caps are byte budgets). */
  private byteLength(value: string): number {
    return new TextEncoder().encode(value).byteLength;
  }

  private dispatchLine(line: string): void {
    if (line.length === 0) return;
    if (!this.stdoutLimiter.allow()) {
      this.onerror?.(new SubprocessTransportError("stdout line rate exceeded"));
      void this.close();
      return;
    }
    let message: JSONRPCMessage;
    try {
      message = JSON.parse(line) as JSONRPCMessage;
    } catch (err) {
      this.onerror?.(
        new SubprocessTransportError(
          `malformed JSON-RPC message — ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }
    this.onmessage?.(message);
  }

  private handleStderr(chunk: string): void {
    if (!this.stderrLimiter.allow(chunk.length)) {
      // Shed silently — telling the subprocess about the back-pressure
      // would just race with its next write.
      return;
    }
    this.stderrBuffer += chunk;
    while (true) {
      const idx = this.stderrBuffer.indexOf("\n");
      if (idx === -1) break;
      const line = this.stderrBuffer.slice(0, idx);
      this.stderrBuffer = this.stderrBuffer.slice(idx + 1);
      if (line.length > 0) this.options.onStderrLine?.(line);
    }
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    if (!this.child) {
      throw new SubprocessTransportError("Transport not started");
    }
    if (this.closed) {
      throw new SubprocessTransportError("Transport closed");
    }
    const line = `${JSON.stringify(message)}\n`;
    this.child.stdin.write(line);
  }

  async close(): Promise<void> {
    if (this.closed || !this.child) {
      this.closed = true;
      this.onclose?.();
      return;
    }
    this.closed = true;
    const child = this.child;
    const grace = this.options.killTimeoutMs ?? 10_000;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (!child.killed) child.kill("SIGTERM");
    const exitPromise = child.exited.then(() => undefined);
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      const t = setTimeout(() => resolve("timeout"), grace);
      void exitPromise.then(() => clearTimeout(t));
    });
    const winner = await Promise.race([exitPromise.then(() => "exit" as const), timeoutPromise]);
    if (winner === "timeout" && !child.killed) {
      child.kill("SIGKILL");
      await exitPromise;
    }
    this.onclose?.();
  }
}
