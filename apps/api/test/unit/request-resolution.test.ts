// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the one resolution of a launch's parameters: the order of the layers, the locks, a
 * replay, which fields the caller gave, and schema errors given back rather than thrown.
 *
 * The merge itself (absent-vs-null, the injected refusal) is covered in
 * `packages/core/test/input-resolution.test.ts`.
 */

import { describe, it, expect } from "bun:test";
import type { JSONSchemaObject } from "@appstrate/core/form";
import { resolveParameters } from "../../src/services/request-resolution.ts";

const SCHEMA: JSONSchemaObject = {
  type: "object",
  properties: {
    tone: { type: "string", default: "neutral" },
    folder: { type: "string", default: "inbox" },
    limit: { type: "integer", default: 10 },
    subject: { type: "string" },
  },
};

const REQUIRES_SUBJECT: JSONSchemaObject = { ...SCHEMA, required: ["subject"] };

type Asked = Parameters<typeof resolveParameters>[0];

const sent = (values?: Record<string, unknown>) => ({ origin: "input" as const, values });

/** The parameters `asked` resolves to; its schema errors fail the test. */
function resolved(asked: Asked) {
  const parameters = resolveParameters(asked);
  if (parameters.errors) throw new Error(JSON.stringify(parameters.errors));
  return parameters;
}

/** What `asked` throws. */
function refusal(asked: Asked): unknown {
  try {
    resolveParameters(asked);
  } catch (err) {
    return err;
  }
  throw new Error("nothing was thrown");
}

describe("resolveParameters — three-layer precedence", () => {
  it("applies author < editor < overlay, last one wins", () => {
    const { input } = resolved({
      inputSchema: SCHEMA,
      settings: { values: { folder: "archive", limit: 50 }, locked: [] },
      overlay: sent({ limit: 100, subject: "ad-hoc" }),
    });

    expect(input).toEqual({
      // author only — no higher layer touches it
      tone: "neutral",
      // editor beats author
      folder: "archive",
      // the overlay beats the editor
      limit: 100,
      // the overlay is the only layer that supplies it
      subject: "ad-hoc",
    });
  });

  it("passes an author default through when it is the only layer", () => {
    expect(resolved({ inputSchema: SCHEMA, overlay: sent() }).input).toEqual({
      tone: "neutral",
      folder: "inbox",
      limit: 10,
    });
  });

  it("lets the caller override an unlocked editor default", () => {
    const { input } = resolved({
      inputSchema: SCHEMA,
      settings: { values: { folder: "archive" }, locked: [] },
      overlay: sent({ folder: "sent" }),
    });
    expect(input.folder).toBe("sent");
  });

  it("lets a schedule's frozen values override an unlocked editor default", () => {
    const { input } = resolved({
      inputSchema: SCHEMA,
      settings: { values: { folder: "archive", limit: 50 }, locked: [] },
      overlay: { origin: "schedule input", values: { limit: 100 } },
    });
    expect(input.limit).toBe(100);
    expect(input.folder).toBe("archive");
  });

  it("refuses caller input on a locked field, naming the field", () => {
    const err = refusal({
      inputSchema: SCHEMA,
      settings: { values: { folder: "archive" }, locked: ["folder"] },
      overlay: sent({ folder: "sent" }),
    });
    expect(err).toMatchObject({
      status: 400,
      code: "locked_input_field",
      param: "input.folder",
      message: expect.stringContaining("'folder'"),
    });
  });

  it("refuses schedule values on a locked field", () => {
    const err = refusal({
      inputSchema: SCHEMA,
      settings: { values: {}, locked: ["folder"] },
      overlay: { origin: "schedule input", values: { folder: "sent" } },
    });
    expect(err).toMatchObject({
      status: 400,
      code: "locked_input_field",
      message: expect.stringMatching(/'folder'.* remove it from the schedule input/),
    });
  });

  it("keeps a locked field resolving from author + editor", () => {
    const { input } = resolved({
      inputSchema: SCHEMA,
      settings: { values: { folder: "archive" }, locked: ["folder", "tone"] },
      overlay: sent({ subject: "hello" }),
    });
    expect(input.folder).toBe("archive");
    expect(input.tone).toBe("neutral");
  });
});

describe("resolveParameters — the verdict of the schema", () => {
  it("gives the errors back, naming the field, and throws nothing", () => {
    const { errors } = resolveParameters({
      inputSchema: REQUIRES_SUBJECT,
      overlay: sent({ limit: "many" }),
    });
    expect(errors?.map((error) => error.field).sort()).toEqual(["limit", "subject"]);
  });

  it("gives back as an error a schema that cannot be compiled", () => {
    const { errors } = resolveParameters({
      inputSchema: { ...SCHEMA, allOf: [] },
      overlay: sent({ subject: "hello" }),
    });
    expect(errors).toEqual([{ field: "", message: expect.any(String) }]);
  });

  it("judges the resolved values: a stored one answers a required field", () => {
    const { input } = resolved({
      inputSchema: REQUIRES_SUBJECT,
      settings: { values: { subject: "stored" }, locked: ["subject"] },
      overlay: sent(),
    });
    expect(input.subject).toBe("stored");
  });

  it("refuses a locked field before it judges the rest", () => {
    const err = refusal({
      inputSchema: REQUIRES_SUBJECT,
      settings: { values: {}, locked: ["tone"] },
      overlay: sent({ tone: "dry", limit: "many" }),
    });
    expect(err).toMatchObject({ status: 400, code: "locked_input_field" });
  });

  it("leaves a file field to the resolution of the files", () => {
    const inputSchema: JSONSchemaObject = {
      type: "object",
      properties: {
        contract: { type: "string", format: "uri", contentMediaType: "application/pdf" },
      },
      required: ["contract"],
    };
    expect(resolved({ inputSchema, overlay: sent() }).input).toEqual({});
    expect(resolved({ inputSchema, overlay: sent({ contract: "not a file" }) }).input).toEqual({
      contract: "not a file",
    });
  });

  it("takes any value for an agent that declares no schema", () => {
    expect(resolved({ inputSchema: undefined, overlay: sent({ any: [1] }) }).input).toEqual({
      any: [1],
    });
  });
});

describe("resolveParameters — a replay", () => {
  const replayed = { input: { folder: "then", subject: "then" }, authoredFields: ["subject"] };

  it("resolves what the run recorded over today's defaults", () => {
    const { input } = resolved({ inputSchema: SCHEMA, overlay: sent(), replayed });
    expect(input).toEqual({ tone: "neutral", folder: "then", limit: 10, subject: "then" });
  });

  it("gives a field locked since the value in force, and refuses nothing", () => {
    const { input } = resolved({
      inputSchema: SCHEMA,
      settings: { values: { folder: "now" }, locked: ["folder"] },
      overlay: sent(),
      replayed,
    });
    expect(input).toMatchObject({ folder: "now", subject: "then" });
  });

  it("puts the input sent in the place of the whole record", () => {
    const { input } = resolved({
      inputSchema: SCHEMA,
      overlay: sent({ subject: "now" }),
      replayed,
    });
    expect(input).toMatchObject({ folder: "inbox", subject: "now" });
  });
});

describe("resolveParameters — the fields the caller gave", () => {
  it("counts a value other than the one in force", () => {
    const { authoredFields } = resolved({
      inputSchema: SCHEMA,
      settings: { values: { folder: "archive" }, locked: [] },
      overlay: sent({ tone: "neutral", folder: "archive", limit: 11, subject: "hello" }),
    });
    expect(authoredFields).toEqual(["limit", "subject"]);
  });

  it("keeps those of the replayed run, and adds the ones changed since", () => {
    const { authoredFields } = resolved({
      inputSchema: SCHEMA,
      overlay: sent({ tone: "dry", folder: "then", subject: "then" }),
      replayed: { input: { folder: "then", subject: "then" }, authoredFields: ["subject"] },
    });
    expect(authoredFields).toEqual(["tone", "subject"]);
  });

  it("never counts a field the platform adds", () => {
    const { input, authoredFields } = resolved({
      inputSchema: SCHEMA,
      injected: { _context_files: ["appfile://file_aaaaaaaa"] },
      overlay: sent({ subject: "hello" }),
    });
    expect(input._context_files).toEqual(["appfile://file_aaaaaaaa"]);
    expect(authoredFields).toEqual(["subject"]);
  });
});
