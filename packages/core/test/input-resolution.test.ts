// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the shared input resolution: the layer merge, the single
 * overlay whose origin lets a host declare which source it has, the
 * host-injected refusal, and the launch contract (locked / prefilled /
 * prompted) the web launch form and the CLI both read.
 */

import { describe, it, expect } from "bun:test";
import type { JSONSchema7, JSONSchemaObject, SchemaWrapper } from "../src/form.ts";
import {
  assertFieldsUnlocked,
  missingFileFields,
  missingRequiredFields,
  partitionInputFields,
  resolveEffectiveInput,
  resolvedInputDefaults,
  withoutLockedFields,
  type AgentInputSettings,
  type AgentLaunchInput,
  type InputOverlayOrigin,
} from "../src/input-resolution.ts";

const SCHEMA: JSONSchemaObject = {
  type: "object",
  properties: {
    tone: { type: "string", default: "neutral" },
    folder: { type: "string", default: "inbox" },
    limit: { type: "integer", default: 10 },
    subject: { type: "string" },
  },
  required: ["subject"],
};

/** A host error carrying both halves of the refusal, so tests can assert them. */
class TestLockedFieldError extends Error {
  constructor(
    readonly field: string,
    readonly origin: InputOverlayOrigin,
  ) {
    super(`locked: ${field} (${origin})`);
  }
}

const lockedFieldError = (field: string, origin: InputOverlayOrigin) =>
  new TestLockedFieldError(field, origin);

describe("resolveEffectiveInput — layer precedence", () => {
  it("applies author < editor < overlay, last one wins", () => {
    const resolved = resolveEffectiveInput({
      schema: SCHEMA,
      editorDefaults: { folder: "archive", limit: 50 },
      overlay: { origin: "input", values: { limit: 100, subject: "ad-hoc" } },
      lockedFieldError,
    });

    expect(resolved).toEqual({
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

  it("resolves an overlay that supplied nothing — author + editor only", () => {
    expect(
      resolveEffectiveInput({
        schema: SCHEMA,
        overlay: { origin: "input", values: undefined },
        lockedFieldError,
      }),
    ).toEqual({
      tone: "neutral",
      folder: "inbox",
      limit: 10,
    });
  });

  it("resolves a scheduled fire the same way — only the origin differs", () => {
    const resolved = resolveEffectiveInput({
      schema: SCHEMA,
      editorDefaults: { folder: "archive" },
      overlay: { origin: "schedule input", values: { folder: "sent" } },
      lockedFieldError,
    });
    expect(resolved.folder).toBe("sent");
  });

  it("leaves a property with no value at any layer ABSENT, not null", () => {
    const resolved = resolveEffectiveInput({
      schema: SCHEMA,
      overlay: { origin: "input", values: undefined },
      lockedFieldError,
    });
    expect("subject" in resolved).toBe(false);
  });

  it("keeps a caller value that is null or empty — only an absent key falls through", () => {
    const resolved = resolveEffectiveInput({
      schema: SCHEMA,
      overlay: { origin: "input", values: { tone: "" } },
      lockedFieldError,
    });
    expect(resolved.tone).toBe("");
  });
});

describe("resolveEffectiveInput — locked fields", () => {
  it("refuses an overlay that sets a locked field, naming the field AND its origin", () => {
    let caught: unknown;
    try {
      resolveEffectiveInput({
        schema: SCHEMA,
        editorDefaults: { folder: "archive" },
        lockedFields: ["folder"],
        overlay: { origin: "input", values: { folder: "sent" } },
        lockedFieldError,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TestLockedFieldError);
    expect((caught as TestLockedFieldError).field).toBe("folder");
    expect((caught as TestLockedFieldError).origin).toBe("input");
  });

  it("names the overlay's own origin, so the refusal points at the schedule", () => {
    let caught: unknown;
    try {
      resolveEffectiveInput({
        lockedFields: ["folder"],
        overlay: { origin: "schedule input", values: { folder: "sent" } },
        lockedFieldError,
      });
    } catch (err) {
      caught = err;
    }
    expect((caught as TestLockedFieldError).origin).toBe("schedule input");
  });

  it("keeps a locked field resolving from the author and editor layers", () => {
    const resolved = resolveEffectiveInput({
      schema: SCHEMA,
      editorDefaults: { folder: "archive" },
      lockedFields: ["folder", "tone"],
      overlay: { origin: "input", values: { subject: "hello" } },
      lockedFieldError,
    });
    expect(resolved.folder).toBe("archive");
    expect(resolved.tone).toBe("neutral");
  });
});

describe("assertFieldsUnlocked", () => {
  it("is a no-op when nothing is locked", () => {
    const overlay = { origin: "input", values: { folder: "sent" } } as const;
    expect(() => assertFieldsUnlocked(overlay, [], lockedFieldError)).not.toThrow();
    expect(() => assertFieldsUnlocked(overlay, undefined, lockedFieldError)).not.toThrow();
  });

  it("is a no-op when the overlay supplied no values", () => {
    expect(() =>
      assertFieldsUnlocked({ origin: "input", values: undefined }, ["folder"], lockedFieldError),
    ).not.toThrow();
  });
});

describe("withoutLockedFields", () => {
  it("drops the locked keys and keeps the rest", () => {
    expect(withoutLockedFields({ a: 1, b: 2, c: 3 }, ["b"])).toEqual({ a: 1, c: 3 });
  });

  it("returns the values untouched when nothing is locked", () => {
    const values = { a: 1 };
    expect(withoutLockedFields(values, [])).toBe(values);
    expect(withoutLockedFields(values, undefined)).toBe(values);
  });
});

describe("launch contract", () => {
  const WRAPPER: SchemaWrapper = {
    schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        folder: { type: "string", default: "inbox" },
        limit: { type: "number" },
        tone: { type: "string" },
      },
      required: ["query", "folder"],
    },
    property_order: ["folder", "query", "limit", "tone"],
  };

  function settings(over: Partial<AgentInputSettings> = {}): AgentInputSettings {
    return { values: {}, locked_fields: [], ...over };
  }

  describe("resolvedInputDefaults", () => {
    it("overlays the stored value on the author default", () => {
      expect(resolvedInputDefaults(WRAPPER, settings({ values: { folder: "archive" } }))).toEqual({
        folder: "archive",
      });
    });

    it("leaves a field no layer supplies absent rather than null", () => {
      const resolved = resolvedInputDefaults(WRAPPER, settings());
      expect(resolved).toEqual({ folder: "inbox" });
      expect("query" in resolved).toBe(false);
    });
  });

  describe("partitionInputFields", () => {
    it("sorts each field into exactly one launch state, in presentation order", () => {
      const partition = partitionInputFields(
        WRAPPER,
        settings({ values: { limit: 10 }, locked_fields: ["tone"] }),
      );
      // `folder` has an author default, `limit` a stored value → both pre-filled.
      expect(partition).toEqual({
        locked: ["tone"],
        prefilled: ["folder", "limit"],
        prompted: ["query"],
      });
    });

    it("keeps a locked field locked even when it also has a value", () => {
      const partition = partitionInputFields(WRAPPER, settings({ locked_fields: ["folder"] }));
      expect(partition.locked).toEqual(["folder"]);
      expect(partition.prefilled).not.toContain("folder");
    });

    it("prompts everything when nothing is decided", () => {
      const bare: SchemaWrapper = {
        schema: { type: "object", properties: { a: { type: "string" }, b: { type: "string" } } },
      };
      expect(partitionInputFields(bare, settings())).toEqual({
        locked: [],
        prefilled: [],
        prompted: ["a", "b"],
      });
    });

    it("returns three empty lists for an agent with no parameters", () => {
      expect(partitionInputFields(undefined, settings())).toEqual({
        locked: [],
        prefilled: [],
        prompted: [],
      });
    });
  });
});

describe("a message to an agent", () => {
  const TEXT: JSONSchema7 = { type: "string" };
  const FILE: JSONSchema7 = { type: "string", format: "uri", contentMediaType: "application/pdf" };
  const FILES: JSONSchema7 = { type: "array", items: FILE };

  /** The input as the agent's detail serves it; `hidden`: locked fields whose value is not shown. */
  function served(
    properties: Record<string, JSONSchema7>,
    {
      values = {},
      hidden = [],
      locked = [],
      ...wrapper
    }: Partial<Omit<SchemaWrapper, "schema">> & {
      required?: string[];
      values?: Record<string, unknown>;
      hidden?: string[];
      locked?: string[];
    } = {},
  ): AgentLaunchInput {
    const { required, ...rest } = wrapper;
    const given = [...Object.keys(values), ...hidden];
    return {
      schema: { type: "object", properties, ...(required ? { required } : {}) },
      ...rest,
      locked_fields: [...locked, ...hidden],
      in_force: { values, sources: Object.fromEntries(given.map((field) => [field, "space"])) },
    };
  }

  describe("missingRequiredFields", () => {
    const required = ["topic"];
    const withDefault = { topic: { ...TEXT, default: "news" } };
    const OPEN = { open: ["topic"], locked: [] };
    const LOCKED = { open: [], locked: ["topic"] };
    const NONE = { open: [], locked: [] };

    it.each<[string, AgentLaunchInput, Record<string, unknown> | undefined, object]>([
      ["with no value", served({ topic: TEXT }, { required }), undefined, OPEN],
      ["that is optional", served({ topic: TEXT }), undefined, NONE],
      ["with an author's default", served(withDefault, { required }), undefined, NONE],
      [
        "with an empty author's default",
        served({ topic: { ...TEXT, default: "" } }, { required }),
        undefined,
        OPEN,
      ],
      [
        "a level fills",
        served({ topic: TEXT }, { required, values: { topic: "a" } }),
        undefined,
        NONE,
      ],
      [
        "a level empties",
        served(withDefault, { required, values: { topic: "" } }),
        undefined,
        OPEN,
      ],
      [
        "a level sets to null",
        served(withDefault, { required, values: { topic: null } }),
        undefined,
        OPEN,
      ],
      [
        "locked with a value",
        served({ topic: TEXT }, { required, values: { topic: "a" }, locked: ["topic"] }),
        undefined,
        NONE,
      ],
      [
        "locked, its value not shown",
        served({ topic: TEXT }, { required, hidden: ["topic"] }),
        undefined,
        NONE,
      ],
      [
        "locked with no value",
        served({ topic: TEXT }, { required, locked: ["topic"] }),
        undefined,
        LOCKED,
      ],
      [
        "locked empty",
        served({ topic: TEXT }, { required, values: { topic: "" }, locked: ["topic"] }),
        undefined,
        LOCKED,
      ],
      ["typed", served({ topic: TEXT }, { required }), { topic: "a" }, NONE],
      [
        "typed over an empty value",
        served({ topic: TEXT }, { required, values: { topic: "" } }),
        { topic: "a" },
        NONE,
      ],
      ["typed empty over a default", served(withDefault, { required }), { topic: "" }, OPEN],
      ["cleared over a default", served(withDefault, { required }), { topic: undefined }, OPEN],
      ["typed false", served({ topic: { type: "boolean" } }, { required }), { topic: false }, NONE],
      ["typed 0", served({ topic: { type: "number" } }, { required }), { topic: 0 }, NONE],
    ])("a required field %s", (_, input, values, missing) => {
      for (const continuesRun of [false, true]) {
        expect(missingRequiredFields(input, { continuesRun, values })).toEqual(missing as never);
      }
    });

    it.each<[string, JSONSchema7, unknown, boolean]>([
      ["a file with none", FILE, undefined, true],
      ["a file set to null", FILE, null, true],
      ["a file with a blank address", FILE, "", true],
      ["a file given", FILE, "upload://upl_1", false],
      ["a list of files with none", FILES, undefined, true],
      ["an empty list of files", FILES, [], true],
      ["a list of blank addresses", FILES, ["", null], true],
      ["a list of one file", FILES, ["upload://upl_1"], false],
    ])(
      "%s: missing from a launch, never from one that goes on with a run",
      (_, field, topic, is) => {
        const input = served({ topic: field }, { required });
        const values = { topic };
        expect(missingRequiredFields(input, { continuesRun: false, values })).toEqual(
          is ? OPEN : NONE,
        );
        expect(missingRequiredFields(input, { continuesRun: true, values })).toEqual(NONE);
      },
    );

    it.each<[string, Parameters<typeof served>[1], object]>([
      ["given by a level", { values: { topic: "appfile://file_1" } }, NONE],
      ["locked with no value", { locked: ["topic"] }, LOCKED],
      ["locked, its value not shown", { hidden: ["topic"] }, NONE],
    ])("a required file %s", (_, how, missing) => {
      const input = served({ topic: FILE }, { required, ...how });
      expect(missingRequiredFields(input, { continuesRun: false })).toEqual(missing as never);
    });

    it("asks for no optional file", () => {
      const input = served({ topic: FILE, others: FILES });
      expect(missingRequiredFields(input, { continuesRun: false })).toEqual(NONE);
    });

    it("names each field that lacks a value, whatever it is called", () => {
      const input = served(
        { message: TEXT, topic: TEXT, tone: TEXT, note: TEXT },
        { required: ["message", "topic", "tone"], locked: ["tone"] },
      );
      expect(missingRequiredFields(input, { continuesRun: false })).toEqual({
        open: ["message", "topic"],
        locked: ["tone"],
      });
      const values = { message: "Hi" };
      expect(missingRequiredFields(input, { continuesRun: false, values })).toEqual({
        open: ["topic"],
        locked: ["tone"],
      });
    });
  });

  describe("missingFileFields", () => {
    const { schema } = served(
      { contract: FILE, annexes: FILES, topic: TEXT, notes: FILES },
      { required: ["contract", "annexes", "topic"] },
    );

    it.each<[string, Record<string, unknown>, string[]]>([
      ["no value", {}, ["contract", "annexes"]],
      ["an empty list", { contract: "data:,a", annexes: [] }, ["annexes"]],
      ["every file", { contract: "data:,a", annexes: ["data:,b"] }, []],
    ])("names the required file fields a run is given no file for: %s", (_, input, missing) => {
      expect(missingFileFields(schema, input)).toEqual(missing);
    });
  });
});
