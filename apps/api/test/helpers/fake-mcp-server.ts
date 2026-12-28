// SPDX-License-Identifier: Apache-2.0

/**
 * A remote MCP server on loopback (Streamable HTTP, stateless, JSON responses), for route tests
 * that reach one through the platform. Configurable tools (paginated by `pageSize`), `serverInfo`,
 * `instructions`, a required bearer, and values a hostile server would have its client echo (a
 * session id, a cursor prefix), a delay (on every request or one method's), event-stream answers;
 * records every request. Its protocol era is `legacy` (the
 * `initialize` handshake, the default), `modern` (MCP 2026-07-28 only) or `dual`.
 * Served by the fake handlers of `@appstrate/mcp-transport/testing`.
 */

import type {
  CallToolResult,
  Implementation,
  Tool,
  ToolAnnotations,
} from "@appstrate/mcp-transport";
import { legacyMcpHandler, modernMcpHandler } from "@appstrate/mcp-transport/testing";
import type { OpenRunToolSourcesInput } from "../../src/services/run-loop/tool-sources/index.ts";

/**
 * A name alone gets the description `Tool <name>` and no annotations. A call answers `result`,
 * else its arguments as JSON text.
 */
export type FakeMcpTool =
  | string
  | {
      name: string;
      title?: string;
      description?: string;
      annotations?: ToolAnnotations;
      outputSchema?: Tool["outputSchema"];
      /** `{ type: "object", properties: {} }` when omitted. */
      inputSchema?: Tool["inputSchema"];
      result?: CallToolResult;
    };

/** What a run hands its model of a result: its texts, whatever tool answered it. */
export const textOnly: OpenRunToolSourcesInput["finishResult"] = async (result) => ({
  content: result.content.map((c) => ({
    type: "text" as const,
    text: (c as { text?: string }).text ?? "",
  })),
  details: undefined,
});

/** A 1×1 transparent PNG as an MCP `image` content block. */
export const PNG_IMAGE_CONTENT = {
  type: "image" as const,
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  mimeType: "image/png",
};

export interface FakeMcpServerOptions {
  tools?: FakeMcpTool[];
  /** Tools per `tools/list` page; omitted = one page. */
  pageSize?: number;
  serverInfo?: Implementation;
  instructions?: string;
  /** The bearer the server accepts; any other `Authorization` answers `rejectStatus`. */
  bearer?: string;
  /** What another `Authorization` than `bearer` answers; 401 when omitted. */
  rejectStatus?: 401 | 403;
  /** Sent as `WWW-Authenticate` on that refusal. */
  challenge?: string;
  /** Answered as `Mcp-Session-Id` on every response: the client echoes it on each request. */
  sessionId?: string;
  /** The protocol era the server speaks; `legacy` when omitted. */
  era?: "legacy" | "modern" | "dual";
  /** Waits this long before answering each request, or only those of `delayedMethod`. */
  delayMs?: number;
  /** The JSON-RPC method `delayMs` applies to; every request when omitted. */
  delayedMethod?: string;
  /** Answers requests as `text/event-stream` (legacy era only). */
  sse?: boolean;
  /** Answers every `tools/call` with this JSON-RPC error instead of calling the tool. */
  callError?: { code: number; message: string; data?: unknown };
  /** What answers every `tools/call`, of that request id, MCP or not. */
  callResponse?: (id: unknown) => Response;
  /**
   * Holds each request of `method` until `until` settles, calling `arrived` as it is received:
   * a test orders exchanges by what the server saw, never by a clock.
   */
  hold?: { method: string; arrived?: () => void; until: Promise<unknown> };
}

export interface FakeMcpServer {
  /** The MCP endpoint, `http://127.0.0.1:<port>/mcp`. */
  url: string;
  origin: string;
  /** The `Authorization` header of every request received, in order. */
  authorizations: (string | null)[];
  /** The HTTP methods received, in order. */
  methods: string[];
  /** Every request's headers and body text, in order. */
  requests: { url: string; headers: Headers; body: string }[];
  /** Lists the tools in the reverse order from now on (stateless eras: the next request). */
  reverseTools(): void;
  /** Serves exactly `next` from now on (stateless eras: the next request). */
  setTools(next: FakeMcpTool[]): void;
  stop(): void;
}

export function startFakeMcpServer(opts: FakeMcpServerOptions = {}): FakeMcpServer {
  const build = (tool: FakeMcpTool) => {
    const { result, ...descriptor } =
      typeof tool === "string" ? { name: tool, description: `Tool ${tool}` } : tool;
    return {
      descriptor: {
        ...descriptor,
        inputSchema: descriptor.inputSchema ?? { type: "object" as const, properties: {} },
      },
      handler: async (args: unknown): Promise<CallToolResult> =>
        result ?? { content: [{ type: "text", text: JSON.stringify(args ?? {}) }] },
    };
  };
  const tools = (opts.tools ?? []).map(build);
  const served = {
    tools,
    ...(opts.pageSize !== undefined ? { pageSize: opts.pageSize } : {}),
    ...(opts.serverInfo ? { serverInfo: opts.serverInfo } : {}),
    ...(opts.instructions ? { instructions: opts.instructions } : {}),
  };
  const authorizations: (string | null)[] = [];
  const methods: string[] = [];
  const requests: { url: string; headers: Headers; body: string }[] = [];

  const era = opts.era ?? "legacy";
  const legacy = legacyMcpHandler({ ...served, ...(opts.sse ? { sse: true } : {}) });
  const handle =
    era === "legacy"
      ? legacy
      : modernMcpHandler({ ...served, ...(era === "dual" ? { legacy } : {}) });

  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.text();
      authorizations.push(req.headers.get("authorization"));
      methods.push(req.method);
      requests.push({ url: req.url, headers: req.headers, body });
      const hold = opts.hold;
      if (hold && body.includes(`"${hold.method}"`)) {
        hold.arrived?.();
        await hold.until.catch(() => {});
      }
      if (opts.delayMs && (!opts.delayedMethod || body.includes(`"${opts.delayedMethod}"`))) {
        await Bun.sleep(opts.delayMs);
      }
      if (new URL(req.url).pathname !== "/mcp") return new Response("not found", { status: 404 });
      if (opts.bearer && req.headers.get("authorization") !== `Bearer ${opts.bearer}`) {
        return new Response("unauthorized", {
          status: opts.rejectStatus ?? 401,
          ...(opts.challenge ? { headers: { "WWW-Authenticate": opts.challenge } } : {}),
        });
      }
      const call = body ? (JSON.parse(body) as { id?: unknown; method?: string }) : {};
      if (opts.callResponse && call.method === "tools/call") return opts.callResponse(call.id);
      if (opts.callError && call.method === "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: call.id, error: opts.callError });
      }
      const res = await handle(
        new Request(req.url, {
          method: req.method,
          headers: req.headers,
          ...(body ? { body } : {}),
        }),
      );
      if (opts.sessionId) res.headers.set("Mcp-Session-Id", opts.sessionId);
      return res;
    },
  });
  const origin = `http://127.0.0.1:${http.port}`;
  return {
    url: `${origin}/mcp`,
    origin,
    authorizations,
    methods,
    requests,
    reverseTools: () => void tools.reverse(),
    setTools: (next) => void tools.splice(0, tools.length, ...next.map(build)),
    stop: () => http.stop(true),
  };
}

/** A server whose answer to a `tools/call` cannot be read: how, and the code its caller gets. */
export interface UnreadableToolAnswer {
  answer: string;
  code: string;
  /** The call's deadline must end it when set, once `opened` said its event stream is open. */
  timesOut?: boolean;
  start(
    tool: string,
    bearer?: string,
    opened?: () => void,
  ): { url: string; origin: string; stop(): void };
}

/**
 * Every way a `tools/call` answered `200` fails after its headers: the exchange's status says
 * nothing of it, on any door.
 */
export const UNREADABLE_TOOL_ANSWERS: UnreadableToolAnswer[] = [
  {
    answer: "an event stream past the deadline",
    code: "upstream_timeout",
    timesOut: true,
    start: (tool, bearer, opened) =>
      relayed(tool, bearer, { afterMs: 3_000, ...(opened ? { opened } : {}) }),
  },
  {
    answer: "an event stream broken before its result",
    code: "upstream_unreachable",
    start: (tool, bearer) => relayed(tool, bearer, {}),
  },
  ...[true, false].map((sse) => ({
    answer: `${sse ? "an event stream" : "a JSON body"} over the exchange bound`,
    code: "upstream_response_too_large",
    start: (tool: string, bearer?: string) => {
      const text = "x".repeat(3 * 1024 * 1024);
      return startFakeMcpServer({
        tools: [{ name: tool, result: { content: [{ type: "text", text }] } }],
        sse,
        ...(bearer ? { bearer } : {}),
      });
    },
  })),
  {
    answer: "a page that is not MCP",
    code: "bad_gateway",
    start: (tool, bearer) =>
      startFakeMcpServer({
        tools: [tool],
        callResponse: () =>
          new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
        ...(bearer ? { bearer } : {}),
      }),
  },
];

function relayed(
  tool: string,
  bearer: string | undefined,
  opts: Parameters<typeof startBreakingEventStreamRelay>[1],
) {
  const upstream = startFakeMcpServer({ tools: [tool], ...(bearer ? { bearer } : {}) });
  const relay = startBreakingEventStreamRelay(upstream.url, opts);
  return {
    url: relay.url,
    origin: relay.origin,
    stop: () => {
      relay.stop();
      upstream.stop();
    },
  };
}

/**
 * A loopback relay to `upstream` (raw HTTP/1.1, one small request per connection) whose answer to
 * `method` is a 200 event stream cut `afterMs` later, without its last chunk: before any event,
 * or, `afterResult`, after the event carrying the upstream's answer. Cut at the socket, so no
 * stream errors on this side. `opened` is called once the stream's headers are sent.
 */
export function startBreakingEventStreamRelay(
  upstream: string,
  opts: { method?: string; afterResult?: boolean; afterMs?: number; opened?: () => void } = {},
) {
  const method = opts.method ?? "tools/call";
  const encoder = new TextEncoder();
  const chunk = (text: string) => `${encoder.encode(text).byteLength.toString(16)}\r\n${text}\r\n`;
  /** The request `head`/`body` asks, answered on `socket`. */
  const answer = async (
    socket: { write(data: string): number; end(): void },
    head: string,
    body: string,
  ) => {
    const [requestLine = "", ...lines] = head.split("\r\n");
    const [verb = "POST", path = "/"] = requestLine.split(" ");
    const headers = new Headers();
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon > 0 && !/^(host|content-length|connection)$/i.test(line.slice(0, colon))) {
        headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
      }
    }
    const res = await fetch(new URL(path, upstream), {
      method: verb,
      headers,
      ...(body ? { body } : {}),
    });
    const text = await res.text();
    if (!body.includes(`"${method}"`)) {
      const type = res.headers.get("content-type") ?? "application/json";
      socket.write(
        `HTTP/1.1 ${res.status} OK\r\ncontent-type: ${type}\r\n` +
          `content-length: ${encoder.encode(text).byteLength}\r\nconnection: close\r\n\r\n${text}`,
      );
      return socket.end();
    }
    socket.write(
      "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n" +
        "transfer-encoding: chunked\r\nconnection: close\r\n\r\n" +
        // A comment sends the headers and opens the stream; the answer, when asked, follows.
        chunk(opts.afterResult ? `event: message\ndata: ${text}\n\n` : ": open\n\n"),
    );
    opts.opened?.();
    setTimeout(() => socket.end(), opts.afterMs ?? 50);
  };
  const server = Bun.listen<{ received: string; handled: boolean }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (socket) => void (socket.data = { received: "", handled: false }),
      data(socket, data) {
        if (socket.data.handled) return;
        socket.data.received += new TextDecoder().decode(data);
        const end = socket.data.received.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = socket.data.received.slice(0, end);
        const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
        const body = socket.data.received.slice(end + 4);
        if (encoder.encode(body).byteLength < length) return;
        socket.data.handled = true;
        void answer(socket, head, body).catch(() => socket.end());
      },
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  return { url: `${origin}/mcp`, origin, stop: () => server.stop(true) };
}
