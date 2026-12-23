// SPDX-License-Identifier: Apache-2.0

/**
 * The tools a loop offers by where its workspace is: in the loop's own
 * directory, somewhere else behind a port, or nowhere.
 */

import { describe, expect, it } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { apiCallSurface } from "../src/api-call-files.ts";
import type { FileUploader } from "../src/harness-tools.ts";
import { PiRunner } from "../src/pi-runner.ts";
import { memoryWorkspace } from "./memory-workspace.ts";
import { offeredTools, stubGatewayModel } from "./helpers.ts";

const notCalled = async (): Promise<never> => {
  throw new Error("not called");
};
const uploader: FileUploader = { content: notCalled, path: notCalled };
const PI_FILE_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

describe("PiRunner — tools per workspace mode", () => {
  it("in its own directory: Pi's file tools and publish_file", async () => {
    const tools = await offeredTools({ fileUploader: uploader });
    expect(tools).toEqual(expect.arrayContaining(["read", "bash", "publish_file"]));
  });

  it("behind a port: publish_file, and no Pi file or search tool", async () => {
    const tools = await offeredTools({
      cwd: undefined,
      workspace: { port: memoryWorkspace(), readToolName: "sandbox__read" },
      fileUploader: uploader,
    });
    expect(tools).toContain("publish_file");
    for (const name of PI_FILE_TOOLS) expect(tools).not.toContain(name);
  });

  it("with no workspace: publish_file for text, and no Pi file tool", async () => {
    const tools = await offeredTools({
      cwd: undefined,
      noWorkspace: true,
      fileUploader: { content: notCalled },
    });
    expect(tools).toContain("publish_file");
    for (const name of PI_FILE_TOOLS) expect(tools).not.toContain(name);
  });

  it("refuses a path uploader with no workspace, and a port beside a directory", () => {
    const model = stubGatewayModel("openai-completions")("http://127.0.0.1:1");
    const port = memoryWorkspace();
    expect(
      () =>
        new PiRunner({
          model,
          systemPrompt: "x",
          task: "x",
          toolBudget: null,
          noWorkspace: true,
          fileUploader: uploader,
        }),
    ).toThrow("no workspace file to publish");
    expect(
      () =>
        new PiRunner({
          model,
          systemPrompt: "x",
          task: "x",
          toolBudget: null,
          cwd: "/tmp",
          workspace: { port, readToolName: null },
        }),
    ).toThrow("`workspace` excludes");
    expect(
      () =>
        new PiRunner({
          model,
          systemPrompt: "x",
          task: "x",
          toolBudget: null,
          noWorkspace: true,
          workspace: { port, readToolName: null },
        }),
    ).toThrow("`workspace` excludes");
  });
});

describe("apiCallSurface", () => {
  it("with a workspace: the file-capable schema and api_upload, files read through the port", async () => {
    const port = memoryWorkspace({ "files/in.json": '{"a":1}' });
    const surface = apiCallSurface(port);
    expect(surface.upload).toBe(true);
    const props = (surface.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(props).toHaveProperty("responseMode");
    expect(JSON.stringify(props.body)).toContain("fromFile");

    const planned = await surface.plan({
      target: "https://api.test/x",
      method: "POST",
      body: { fromFile: "files/in.json" },
      responseMode: { toFile: "outputs/out.json" },
    });
    if ("error" in planned) throw new Error(planned.error);
    expect(planned.responseToFile).toBe("outputs/out.json");
    expect(planned.args).not.toHaveProperty("responseMode");
    const body = planned.args.body as { fromBytes: string };
    expect(new TextDecoder().decode(Uint8Array.fromBase64(body.fromBytes))).toBe('{"a":1}');
    expect(port.reads).toEqual(["files/in.json"]);
  });

  it("with a workspace: a .json file body is planned as JSON, its bytes unread by the rule", async () => {
    const surface = apiCallSurface(memoryWorkspace({ "in.json": "not json", "in.csv": "a,b" }));
    const headersOf = async (fromFile: string, headers?: Record<string, string>) => {
      const planned = await surface.plan({
        target: "https://api.test/x",
        method: "POST",
        ...(headers ? { headers } : {}),
        body: { fromFile },
      });
      if ("error" in planned) throw new Error(planned.error);
      return planned.args.headers;
    };
    expect(await headersOf("in.json")).toEqual({ "Content-Type": "application/json" });
    const typed = { "content-type": "application/vnd.api+json" };
    expect(await headersOf("in.json", typed)).toEqual(typed);
    expect(await headersOf("in.csv")).toBeUndefined();
  });

  it("without one: the inline schema alone, a file form refused", async () => {
    const surface = apiCallSurface(null);
    expect(surface.upload).toBe(false);
    const props = (surface.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(props).not.toHaveProperty("responseMode");
    const forms = (props.body as { anyOf: { properties?: object }[] }).anyOf;
    expect(forms.flatMap((form) => Object.keys(form.properties ?? {}))).not.toContain("fromFile");

    const refused = await surface.plan({
      method: "POST",
      target: "https://api.test/x",
      body: { fromFile: "files/in.json" },
    });
    expect(refused).toHaveProperty("error");
    const inline = { method: "POST", target: "https://api.test/x", body: "hi" };
    expect(await surface.plan(inline)).toEqual({ args: inline });
  });

  for (const [where, port] of [
    ["with a workspace", memoryWorkspace()],
    ["without one", null],
  ] as const) {
    it(`${where}: a JSON body passes the announced schema and is planned as text`, async () => {
      const surface = apiCallSurface(port);
      const call = { method: "POST", target: "https://api.test/x" };
      const announced = (body: unknown) =>
        validateToolArguments(
          { name: "api_call", description: "", parameters: surface.inputSchema } as never,
          { type: "toolCall", id: "c1", name: "api_call", arguments: { ...call, body } } as never,
        );
      for (const body of [{ url: "https://a.test", nested: { n: 1 } }, {}]) {
        expect(announced(body)).toEqual({ ...call, body });
        expect(await surface.plan({ ...call, body })).toEqual({
          args: {
            ...call,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
        });
      }
      // An object that names a body form is that form or nothing, never JSON.
      for (const body of [{ fromBytes: "aGk=" }, { fromFile: "a.json", note: "x" }]) {
        expect(() => announced(body)).toThrow("Validation failed");
        expect(await surface.plan({ ...call, body })).toHaveProperty("error");
      }
    });
  }
});
