// SPDX-License-Identifier: Apache-2.0

/**
 * A TCP tunnel to a target through an HTTP CONNECT proxy — the sidecar's
 * per-run egress listener, handed to the runner as `HTTPS_PROXY`. What
 * travels in the tunnel is opaque to the proxy: it sees bytes.
 *
 * Copied unchanged into each system package that needs it, from the reference
 * in `scripts/system-packages-shared/` (`build:system-packages` refuses a copy
 * that differs). What a package does with it is written in its own `index.ts`.
 *
 * Two surfaces: the exports (`dial` opens a tunnel, `proxyUrlFromEnv` reads
 * the proxy URL), and the file run as a program, `bun <this file> <host>
 * <port>`, which splices its own stdin/stdout onto a tunnel (`main` runs only
 * under `import.meta.main`). A program is started from a command string, not
 * an import edge — which is why `knip.config.ts` lists the file as an entry.
 */

import { connect, type Socket } from "node:net";

export interface ConnectVerdict {
  ok: boolean;
  /** The proxy's status line, verbatim — a refusal must stay legible. */
  statusLine: string;
  /** Bytes that arrived after the header and belong to the tunnel. */
  rest: Buffer;
}

/**
 * Parse the start of a CONNECT response. Returns null until the blank line
 * terminating the header has arrived.
 */
export function parseConnectResponse(banner: Buffer): ConnectVerdict | null {
  const end = banner.indexOf("\r\n\r\n");
  if (end === -1) return null;
  const statusLine = banner.subarray(0, end).toString("latin1").split("\r\n", 1)[0]!;
  return {
    ok: /^HTTP\/1\.[01] 2\d\d/.test(statusLine),
    statusLine,
    rest: banner.subarray(end + 4),
  };
}

/** Resolve the proxy URL from the env the sidecar's adapter sets. */
export function proxyUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? null;
  return raw && raw.trim() !== "" ? raw.trim() : null;
}

const MAX_HEADER_BYTES = 16 * 1024;

/**
 * Open a tunnel to `host:port` through the proxy at `proxyUrl`. Resolves once
 * the proxy accepted, with the socket and any tunnel bytes that arrived with
 * its header; rejects with the proxy's own status line when it refused, and
 * with `CONNECT tunnel closed by the proxy without a response` when it closed
 * the connection first (the sidecar's answer to a target it could not reach).
 * With `timeoutMs`, a proxy still silent at that deadline is treated the same:
 * the socket is destroyed and the same rejection follows. Without it, dial
 * waits as long as the connection stays open.
 */
export function dial(
  proxyUrl: string,
  host: string,
  port: number,
  opts: { timeoutMs?: number } = {},
): Promise<{ socket: Socket; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      reject(new Error(`proxy is not a URL: ${proxyUrl}`));
      return;
    }
    const proxyPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    const socket = connect(proxyPort, parsed.hostname, () => {
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
    });
    const deadline =
      opts.timeoutMs === undefined ? undefined : setTimeout(() => socket.destroy(), opts.timeoutMs);

    let banner = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      banner = Buffer.concat([banner, chunk]);
      const verdict = parseConnectResponse(banner);
      if (!verdict) {
        if (banner.length > MAX_HEADER_BYTES) {
          socket.destroy();
          reject(new Error("CONNECT response header exceeded 16 KiB"));
        }
        return;
      }
      socket.removeListener("data", onData);
      if (!verdict.ok) {
        socket.destroy();
        // The sidecar answers a blocked target here. Surfacing its own
        // status line is what makes an SSRF refusal read as a refusal
        // instead of a dead host.
        reject(new Error(`CONNECT refused by proxy: ${verdict.statusLine}`));
        return;
      }
      clearTimeout(deadline);
      resolve({ socket, rest: verdict.rest });
    };
    socket.on("data", onData);
    socket.once("error", (err) => reject(new Error(`CONNECT dial failed: ${err.message}`)));
    // Settled already when the proxy answered or the socket failed: a later reject is a no-op.
    socket.once("close", () => {
      clearTimeout(deadline);
      reject(new Error("CONNECT tunnel closed by the proxy without a response"));
    });
  });
}

async function main(argv: string[]): Promise<void> {
  const [host, portArg] = argv;
  const port = Number(portArg ?? "22");
  if (!host || !Number.isInteger(port) || port <= 0) {
    process.stderr.write("usage: proxy-connect.ts <host> <port>\n");
    process.exit(2);
  }
  const proxyUrl = proxyUrlFromEnv();
  if (!proxyUrl) {
    process.stderr.write("proxy-connect: HTTPS_PROXY is not set\n");
    process.exit(2);
  }

  let tunnel: { socket: Socket; rest: Buffer };
  try {
    tunnel = await dial(proxyUrl, host, port);
  } catch (err) {
    process.stderr.write(`proxy-connect: ${(err as Error).message}\n`);
    process.exit(1);
  }

  const { socket, rest } = tunnel;
  if (rest.length > 0) process.stdout.write(rest);
  socket.pipe(process.stdout);
  process.stdin.pipe(socket);
  socket.once("close", () => process.exit(0));
  socket.once("error", () => process.exit(1));
  process.stdin.once("end", () => socket.end());
}

if ((import.meta as unknown as { main?: boolean }).main === true) {
  void main(process.argv.slice(2));
}
