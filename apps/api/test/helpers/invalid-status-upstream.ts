// SPDX-License-Identifier: Apache-2.0

/**
 * A loopback upstream answering every request `999 Denied`, as some anti-bot fronts do, with the
 * header `X-Why: bot` and the text `no`. Raw TCP: `Bun.serve` refuses to send that status.
 */
export function startInvalidStatusUpstream() {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data: (socket) =>
        void socket.end(
          "HTTP/1.1 999 Denied\r\nX-Why: bot\r\nContent-Type: text/plain\r\n" +
            "Content-Length: 2\r\n\r\nno",
        ),
    },
  });
  return { origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
