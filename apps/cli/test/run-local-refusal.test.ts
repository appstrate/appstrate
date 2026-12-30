// SPDX-License-Identifier: Apache-2.0

/**
 * A local run the CLI refuses registers nothing on the instance: a run registered there is one
 * the platform shows, failed. Drives the real `src/cli.ts` in a child against a fake instance.
 */

import { describe, it, expect } from "bun:test";
import { agentBundle, runLocalBundle } from "./helpers/local-run.ts";

const AGENT = {
  name: "@acme/hello",
  version: "1.0.0",
  type: "agent",
  schema_version: "0.1",
  display_name: "Hello",
};

/** It needs a message, and a parameter. */
const DEMANDING = {
  ...AGENT,
  input: {
    schema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
  },
  _meta: { "dev.appstrate/interaction": { message: { required: true } } },
};

describe("appstrate run — local refusal", () => {
  for (const { name, agent, prompt, refusal } of [
    {
      name: "a blank prompt with neither message nor input",
      agent: AGENT,
      prompt: " \n",
      refusal: "prompt.md) is empty",
    },
    {
      name: "a missing message, ahead of a missing parameter",
      agent: DEMANDING,
      prompt: "Do it.",
      refusal: "Agent '@acme/hello' needs a message to start: pass --message <text>.",
    },
  ]) {
    it(`refuses ${name} before registering a run on the instance`, async () => {
      const requests: string[] = [];
      const server = Bun.serve({
        port: 0,
        fetch: (req) => {
          requests.push(`${req.method} ${new URL(req.url).pathname}`);
          return new Response("unexpected", { status: 500 });
        },
      });
      try {
        const { stdout, stderr, exitCode } = await runLocalBundle(agentBundle(agent, prompt), {
          instance: `http://127.0.0.1:${server.port}`,
          args: [
            "--model-api",
            "anthropic-messages",
            "--model",
            "claude-test",
            "--llm-api-key",
            "sk-test",
          ],
        });

        expect(stdout + stderr).toContain(refusal);
        expect(exitCode).not.toBe(0);
        expect(requests).toEqual([]);
      } finally {
        server.stop(true);
      }
    }, 30_000);
  }
});
