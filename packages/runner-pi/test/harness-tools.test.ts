// SPDX-License-Identifier: Apache-2.0

/**
 * The harness tools `output` and `publish_file`, driven through the Pi tool
 * each extension registers: a valid call records its transcript step and
 * replies; a refused call throws, Pi's tool-error signal, and records nothing.
 * The runner's handling of those steps is pinned in `output-tool.test.ts`.
 */

import { beforeEach, describe, it, expect } from "bun:test";
import {
  buildOutputExtension,
  buildPublishFileExtension,
  filePublishedStep,
  PUBLISH_FILE_CONTENT_MAX_BYTES,
  type FileUploader,
  type PublishedFile,
} from "../src/harness-tools.ts";
import type { TranscriptStepEntry } from "../src/transcript/driver.ts";
import type { ExtensionFactory } from "../src/pi-sdk.ts";

interface RegisteredTool {
  name: string;
  description: string;
  parameters: Record<string, any>;
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<{ content: Array<{ type: string; text: string }> }>;
}

const emitted: TranscriptStepEntry[] = [];
const emit = async (step: TranscriptStepEntry): Promise<void> => {
  emitted.push(step);
};
beforeEach(() => {
  emitted.length = 0;
});

/** Run an extension factory against a stub Pi and return the tool it registered. */
function registered(factory: ExtensionFactory): RegisteredTool {
  const tools: RegisteredTool[] = [];
  factory({ registerTool: (tool: RegisteredTool) => tools.push(tool) } as never);
  expect(tools).toHaveLength(1);
  return tools[0]!;
}

const output = (schema: Record<string, unknown>) => registered(buildOutputExtension(schema, emit));

const publishedFile: PublishedFile = {
  id: "file_primary",
  uri: "appfile://file_primary",
  name: "Final report.html",
  mime: "text/html",
  size: 42,
  sha256: "abc123",
};

describe("output — schema exposure", () => {
  it("preserves the output schema description, defaulting when absent", () => {
    const withDesc = output({
      type: "object",
      description: "Customer order summary",
      properties: { orderId: { type: "string" } },
    });
    expect(withDesc.parameters.properties.data.description).toBe("Customer order summary");

    const noDesc = output({ type: "object", properties: { count: { type: "number" } } });
    expect(noDesc.parameters.properties.data.description).toBe(
      "JSON object to return as the run output",
    );
  });
});

describe("output — a run that can launch runs", () => {
  it("says it is refused while a launched run lives, only when it can be", () => {
    const told = "refused while a run launched from this run is still running";
    const refusable = registered(
      buildOutputExtension({ type: "object" }, emit, async () => undefined),
    );
    expect(refusable.description).toContain(told);
    expect(output({ type: "object" }).description).not.toContain(told);
  });
});

describe("output — validation", () => {
  it("refuses empty data when required fields are declared, without emitting", async () => {
    const tool = output({
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    });
    await expect(tool.execute("call-1", { data: {} })).rejects.toThrow(
      /validation failed[\s\S]*name/,
    );
    expect(emitted).toHaveLength(0);
  });

  it("refuses type mismatches", async () => {
    const tool = output({
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
    });
    await expect(tool.execute("call-1", { data: { count: "not a number" } })).rejects.toThrow(
      "validation failed",
    );
    expect(emitted).toHaveLength(0);
  });

  it("accepts valid data and records an output step", async () => {
    const tool = output({
      type: "object",
      properties: { name: { type: "string" }, age: { type: "number" } },
      required: ["name", "age"],
    });
    const result = await tool.execute("call-1", { data: { name: "Ada", age: 36 } });
    expect(result.content[0]!.text).toBe("Output recorded");
    expect(emitted).toEqual([
      { kind: "step", type: "output", level: "info", data: { output: { name: "Ada", age: 36 } } },
    ]);
  });
});

describe("output — schema dialect and compile failure", () => {
  // The in-container check pre-empts the server's post-hoc `validateOutput`,
  // so both sides must speak the same dialect: JSON Schema 2020-12.
  it("compiles a 2020-12-only schema and enforces it", async () => {
    const tool = output({
      type: "object",
      properties: {
        pair: {
          type: "array",
          prefixItems: [{ type: "string" }, { type: "number" }],
          minItems: 2,
        },
      },
      required: ["pair"],
    });

    await expect(tool.execute("call-1", { data: { pair: [1, "x"] } })).rejects.toThrow(
      "validation failed",
    );
    await tool.execute("call-2", { data: { pair: ["x", 1] } });
    expect(emitted).toHaveLength(1);
  });

  it("refuses every output when the declared schema cannot compile", async () => {
    const tool = output({
      type: "object",
      properties: { n: { type: "not-a-json-schema-type" } },
    });
    await expect(tool.execute("call-1", { data: { anything: true } })).rejects.toThrow(
      "cannot be compiled",
    );
    expect(emitted).toHaveLength(0);
  });

  it("compiles two schemas carrying the same $id in one process", async () => {
    const schema = {
      $id: "https://example.test/out.json",
      type: "object",
      properties: { n: { type: "number" } },
      required: ["n"],
    };
    for (const tool of [output({ ...schema }), output({ ...schema })]) {
      await expect(tool.execute("call-1", { data: { n: "nope" } })).rejects.toThrow(
        "validation failed",
      );
      await tool.execute("call-2", { data: { n: 1 } });
    }
    expect(emitted).toHaveLength(2);
  });
});

describe("publish_file", () => {
  type Request = ["path", string, string | undefined] | ["content", string, string];

  /** The tool around an uploader that records what it receives; `workspace`: it also reads paths. */
  function publishRecording(workspace = true) {
    const requests: Request[] = [];
    const uploader: FileUploader = {
      content: async (text, name) => {
        requests.push(["content", text, name]);
        return publishedFile;
      },
      ...(workspace
        ? {
            path: async (path: string, name?: string) => {
              requests.push(["path", path, name]);
              return publishedFile;
            },
          }
        : {}),
    };
    return { tool: registered(buildPublishFileExtension(uploader, emit)), requests };
  }

  it("with a workspace, declares `path`, `content` and `name`, none required", () => {
    const { tool } = publishRecording();
    expect(tool.name).toBe("publish_file");
    expect(Object.keys(tool.parameters.properties).sort()).toEqual(["content", "name", "path"]);
    expect(tool.parameters.required).toBeUndefined();
    expect(tool.parameters.additionalProperties).toBe(false);
  });

  it("says whose end publishes `./outputs/` in a workspace shared with another run", () => {
    const upload = async () => publishedFile;
    const described = (shared: boolean) =>
      JSON.stringify(
        registered(
          buildPublishFileExtension(
            {
              content: upload,
              path: upload,
              ...(shared ? { sharedWorkspace: true as const } : {}),
            },
            emit,
          ),
        ),
      );
    expect(described(true)).toContain("at the end of the run that owns this shared workspace");
    expect(described(true)).not.toContain("published automatically at the end of the run");
    expect(described(false)).toContain("published automatically at the end of the run");
  });

  it("without a workspace, declares only `content` and `name`, both required", () => {
    const { tool } = publishRecording(false);
    expect(Object.keys(tool.parameters.properties).sort()).toEqual(["content", "name"]);
    expect(tool.parameters.required).toEqual(["content", "name"]);
    expect(JSON.stringify(tool)).not.toContain("outputs/");
  });

  it("uploads with (path, name) and records a file_published step", async () => {
    const { tool, requests } = publishRecording();
    const result = await tool.execute("call-1", {
      path: "outputs/final.html",
      name: "Final report.html",
    });
    expect(result.content[0]!.text).toBe("Published Final report.html → appfile://file_primary");
    expect(requests).toEqual([["path", "outputs/final.html", "Final report.html"]]);
    expect(emitted).toEqual([filePublishedStep(publishedFile)]);
  });

  it("uploads text with (content, name), with or without a workspace", async () => {
    for (const workspace of [true, false]) {
      const { tool, requests } = publishRecording(workspace);
      await tool.execute("call-1", { content: "# Rapport", name: "rapport-ventes.md" });
      expect(requests).toEqual([["content", "# Rapport", "rapport-ventes.md"]]);
    }
    expect(emitted).toEqual([filePublishedStep(publishedFile), filePublishedStep(publishedFile)]);
  });

  it("takes exactly one of `path` and `content`", async () => {
    const { tool, requests } = publishRecording();
    await expect(
      tool.execute("call-1", { path: "a.md", content: "x", name: "a.md" }),
    ).rejects.toThrow("exactly one of `path` and `content`");
    await expect(tool.execute("call-1", { name: "a.md" })).rejects.toThrow(
      "exactly one of `path` and `content`",
    );
    expect(requests).toHaveLength(0);
    expect(emitted).toHaveLength(0);
  });

  it("without a workspace, refuses a call with no `content`, `path` being no argument of it", async () => {
    const { tool, requests } = publishRecording(false);
    await expect(tool.execute("call-1", { path: "a.md", name: "a.md" })).rejects.toThrow(
      "requires `content`",
    );
    expect(requests).toHaveLength(0);
  });

  it("requires a `name` with `content`", async () => {
    const { tool, requests } = publishRecording();
    for (const name of [undefined, ""]) {
      await expect(tool.execute("call-1", { content: "x", name })).rejects.toThrow(
        "non-empty `name` with `content`",
      );
    }
    expect(requests).toHaveLength(0);
  });

  it("caps `content` at 1 MiB of UTF-8", async () => {
    const { tool, requests } = publishRecording();
    // "é" is two UTF-8 bytes: half the cap in characters is the cap in bytes.
    const atCap = "é".repeat(PUBLISH_FILE_CONTENT_MAX_BYTES / 2);
    await tool.execute("call-1", { content: atCap, name: "a.txt" });
    await expect(tool.execute("call-1", { content: `${atCap}x`, name: "a.txt" })).rejects.toThrow(
      `over the ${PUBLISH_FILE_CONTENT_MAX_BYTES}-byte cap`,
    );
    expect(requests).toHaveLength(1);
  });

  it("builds the file_published step from the stored file", () => {
    expect(filePublishedStep(publishedFile)).toEqual({
      kind: "step",
      type: "file_published",
      level: "info",
      data: {
        file_id: "file_primary",
        uri: "appfile://file_primary",
        name: "Final report.html",
        mime: "text/html",
        size: 42,
        sha256: "abc123",
      },
    });
  });

  it("ignores an undeclared argument instead of refusing the call", async () => {
    const { tool, requests } = publishRecording();
    await tool.execute("call-1", { path: "outputs/final.html", extra: "x" });
    expect(requests).toEqual([["path", "outputs/final.html", undefined]]);
    expect(emitted).toHaveLength(1);
  });

  it("normalizes an empty `name` to undefined on the way to the path uploader", async () => {
    // A model with nothing better to send fills the optional field with "";
    // the uploader then falls back to the on-disk file name.
    const { tool, requests } = publishRecording();
    await tool.execute("call-1", { path: "outputs/notes.md", name: "" });
    expect(requests).toEqual([["path", "outputs/notes.md", undefined]]);
  });

  it("refuses an empty path", async () => {
    const { tool, requests } = publishRecording();
    await expect(tool.execute("call-1", { path: "" })).rejects.toThrow("non-empty `path`");
    expect(requests).toHaveLength(0);
    expect(emitted).toHaveLength(0);
  });

  it("hands the call's signal to the uploader", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const tool = registered(
      buildPublishFileExtension(
        {
          content: async (_text, _name, signal) => {
            signals.push(signal);
            return publishedFile;
          },
          path: async (_path, _name, signal) => {
            signals.push(signal);
            return publishedFile;
          },
        },
        emit,
      ),
    );
    const call = new AbortController();
    await tool.execute("call-1", { path: "a.txt" }, call.signal);
    await tool.execute("call-1", { content: "x", name: "a.txt" }, call.signal);
    expect(signals).toEqual([call.signal, call.signal]);
  });

  it("refuses the call with the upload's failure", async () => {
    const fail = async (): Promise<PublishedFile> => {
      throw new Error("quota exceeded");
    };
    const tool = registered(buildPublishFileExtension({ content: fail, path: fail }, emit));
    await expect(tool.execute("call-1", { path: "a.txt" })).rejects.toThrow(
      "Failed to publish 'a.txt': quota exceeded",
    );
    await expect(tool.execute("call-1", { content: "x", name: "b.md" })).rejects.toThrow(
      "Failed to publish 'b.md': quota exceeded",
    );
    expect(emitted).toHaveLength(0);
  });
});
