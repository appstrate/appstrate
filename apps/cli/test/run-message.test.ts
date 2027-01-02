// SPDX-License-Identifier: Apache-2.0

/**
 * `appstrate run --message` and `--attach`, from the command line to what the instance and the model
 * receive. Drives the real `src/cli.ts` in a child against a fake instance.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCliWithEnv } from "./helpers/isolated-process.ts";
import { agentBundle, geminiAt, registeredRun, runLocalBundle } from "./helpers/local-run.ts";

const AGENT = {
  name: "@acme/hello",
  version: "1.0.0",
  type: "agent",
  schema_version: "0.1",
  display_name: "Hello",
  _meta: { "dev.appstrate/interaction": { message: { required: true, attachments: true } } },
};
const MESSAGE = "  Sort my inbox.\n\n";

describe("appstrate run — a message", () => {
  let home: string;
  let instance: ReturnType<typeof Bun.serve>;
  /** Every request the instance got, in order. */
  let requests: Array<{ path: string; body: string }>;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "appstrate-run-message-"));
    requests = [];
    instance = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const { pathname: path, origin } = new URL(req.url);
        const body = await req.text();
        requests.push({ path, body });
        if (path === "/api/uploads") {
          const { name, mime } = JSON.parse(body) as { name: string; mime: string };
          return Response.json({
            uri: `upload://${name}`,
            url: `${origin}/bytes/${name}`,
            method: "PUT",
            headers: { "Content-Type": mime },
          });
        }
        if (path === "/api/agents/@acme/hello/run") return Response.json({ id: "run_1" });
        if (path === "/api/runs/remote") return Response.json(registeredRun(origin));
        if (path === "/api/runs/run_1") return Response.json({ id: "run_1", status: "success" });
        if (path.endsWith(":streamGenerateContent")) return new Response(null, { status: 403 });
        return Response.json({ object: "list", data: [], hasMore: false });
      },
    });
  });

  afterEach(async () => {
    instance.stop(true);
    await rm(home, { recursive: true, force: true });
  });

  /** The body of the only request whose path ends with `path`. */
  const received = (path: string) => {
    const bodies = requests.filter((request) => request.path.endsWith(path));
    expect(bodies).toHaveLength(1);
    return JSON.parse(bodies[0]!.body);
  };

  const runOnPlatform = (...args: string[]) =>
    runCliWithEnv(
      home,
      {
        APPSTRATE_API_KEY: `apst_${"a".repeat(32)}`,
        APPSTRATE_INSTANCE: instance.url.origin,
        APPSTRATE_SPACE_ID: "spc_test",
      },
      ...["run", "@acme/hello", ...args],
    );

  it("reaches a run on the platform, its text as it was written and its files in order", async () => {
    const [report, notes] = [join(home, "report.pdf"), join(home, "notes.txt")];
    await Promise.all([writeFile(report, "%PDF-1.7"), writeFile(notes, "hello")]);

    const files = ["--attach", report, "--attach", notes];
    const { exitCode } = await runOnPlatform("--message", MESSAGE, ...files);

    expect(received("/api/agents/@acme/hello/run")).toEqual({
      input: {},
      message: { text: MESSAGE, files: ["upload://report.pdf", "upload://notes.txt"] },
    });
    expect(exitCode).toBe(0);
  }, 30_000);

  it("sends nothing at all when one path is wrong, and names it", async () => {
    const [report, missing] = [join(home, "report.pdf"), join(home, "missing.pdf")];
    await writeFile(report, "%PDF-1.7");

    const { stdout, stderr, exitCode } = await runOnPlatform(
      ...["--attach", report, "--attach", missing],
    );

    expect(stdout + stderr).toContain(missing);
    expect(exitCode).toBe(1);
    expect(requests).toEqual([]);
  }, 30_000);

  it("reaches the model and the record of a run executed here, and is its task without a prompt", async () => {
    const { args, env } = geminiAt(instance.url.origin);
    await runLocalBundle(agentBundle(AGENT, " \n"), {
      instance: instance.url.origin,
      args: ["--message", MESSAGE, ...args],
      env,
    });

    expect(received("/api/runs/remote").message).toEqual({ text: MESSAGE });
    const { contents } = received(":streamGenerateContent");
    expect(contents[0].parts[0].text).toContain(MESSAGE);
  }, 30_000);
});
