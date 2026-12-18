// SPDX-License-Identifier: Apache-2.0

/**
 * The scripted OpenAI-compatible model of the suite's instance (`SYSTEM_PROVIDER_KEYS` in
 * `playwright.config.ts`). An agent run executes for real on an instance with no sandbox
 * backend, its loop in the API process, so its model calls land here: every
 * `POST /v1/chat/completions` is answered with one streamed text reply, and `GET /health`
 * tells Playwright the server is up. It holds no state and checks no key.
 */

import { createServer } from "node:http";
import { E2E_MODEL_PORT } from "./helpers/base-url.ts";
import { completionStream } from "./helpers/completion-stream.ts";

/** What the scripted model says to every request. */
const REPLY = "Done.";

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200).end("ok");
    return;
  }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  let model: string | undefined;
  try {
    ({ model } = JSON.parse(Buffer.concat(chunks).toString()) as { model?: string });
  } catch {
    res.writeHead(400).end();
    return;
  }
  res
    .writeHead(200, { "content-type": "text/event-stream" })
    .end(completionStream("e2e-scripted", model ?? "scripted", REPLY));
});

server.listen(E2E_MODEL_PORT, "127.0.0.1");
