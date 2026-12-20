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
  type PublishedFile,
} from "../src/harness-tools.ts";
import type { TranscriptStepEntry } from "../src/transcript/driver.ts";
import type { ExtensionFactory } from "../src/pi-sdk.ts";

interface RegisteredTool {
  name: string;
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
  /** The tool around an uploader that records each `(path, name)` it receives. */
  function publishRecording() {
    const requests: Array<[string, string | undefined]> = [];
    const tool = registered(
      buildPublishFileExtension(async (path, name) => {
        requests.push([path, name]);
        return publishedFile;
      }, emit),
    );
    return { tool, requests };
  }

  it("is named publish_file and declares only `path` and `name`", () => {
    const { tool } = publishRecording();
    expect(tool.name).toBe("publish_file");
    expect(Object.keys(tool.parameters.properties).sort()).toEqual(["name", "path"]);
    expect(tool.parameters.required).toEqual(["path"]);
  });

  it("uploads with (path, name) and records a file_published step", async () => {
    const { tool, requests } = publishRecording();
    const result = await tool.execute("call-1", {
      path: "outputs/final.html",
      name: "Final report.html",
    });
    expect(result.content[0]!.text).toBe("Published Final report.html → appfile://file_primary");
    expect(requests).toEqual([["outputs/final.html", "Final report.html"]]);
    expect(emitted).toEqual([filePublishedStep(publishedFile)]);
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
    expect(requests).toEqual([["outputs/final.html", undefined]]);
    expect(emitted).toHaveLength(1);
  });

  it("normalizes an empty `name` to undefined on the way to the uploader", async () => {
    // A model with nothing better to send fills the optional field with "";
    // the uploader then falls back to the on-disk file name.
    const { tool, requests } = publishRecording();
    await tool.execute("call-1", { path: "outputs/notes.md", name: "" });
    expect(requests).toEqual([["outputs/notes.md", undefined]]);
  });

  it("refuses a missing path", async () => {
    const { tool, requests } = publishRecording();
    await expect(tool.execute("call-1", {})).rejects.toThrow("non-empty `path`");
    expect(requests).toHaveLength(0);
    expect(emitted).toHaveLength(0);
  });

  it("hands the call's signal to the uploader", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const tool = registered(
      buildPublishFileExtension(async (_path, _name, signal) => {
        signals.push(signal);
        return publishedFile;
      }, emit),
    );
    const call = new AbortController();
    await tool.execute("call-1", { path: "a.txt" }, call.signal);
    expect(signals).toEqual([call.signal]);
  });

  it("refuses the call with the upload's failure", async () => {
    const tool = registered(
      buildPublishFileExtension(async () => {
        throw new Error("quota exceeded");
      }, emit),
    );
    await expect(tool.execute("call-1", { path: "a.txt" })).rejects.toThrow(
      "Failed to publish 'a.txt': quota exceeded",
    );
    expect(emitted).toHaveLength(0);
  });
});
