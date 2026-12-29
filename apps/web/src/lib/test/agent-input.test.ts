// SPDX-License-Identifier: Apache-2.0

/**
 * The client half of input resolution.
 *
 * A launch form that seeds or submits the wrong values is not a cosmetic bug:
 * sending a locked field builds a request the server refuses with 400
 * `locked_input_field`, and echoing a resolved value back freezes it onto the
 * caller's layer. These tests pin the seed, the subset and the submitted delta
 * against the server's layers. The field partition and the layer-1+2 overlay
 * are core's (`packages/core/test/input-resolution.test.ts`).
 */

import { describe, it, expect } from "bun:test";
import type { SchemaWrapper } from "@appstrate/core/form";
import {
  partitionInputFields,
  resolvedInputDefaults,
  type AgentInputSettings,
} from "@appstrate/core/input-resolution";
import {
  formatInputValue,
  hasInputFields,
  initialInputValues,
  inputValuesPatch,
  launchInput,
  messageFields,
  messageValues,
  toggleInputLock,
  changedInputValues,
  storedInputValues,
  subsetWrapper,
  takenByInput,
} from "../agent-input";

const WRAPPER: SchemaWrapper = {
  schema: {
    type: "object",
    properties: {
      query: { type: "string", title: "Query" },
      folder: { type: "string", default: "inbox" },
      limit: { type: "number" },
      tone: { type: "string" },
    },
    required: ["query", "folder"],
  },
  ui_hints: { query: { placeholder: "Search…" }, tone: { placeholder: "Neutral" } },
  file_constraints: { query: { accept: ".pdf" } },
  property_order: ["folder", "query", "limit", "tone"],
};

function settings(over: Partial<AgentInputSettings> = {}): AgentInputSettings {
  return { values: {}, locked_fields: [], ...over };
}

describe("subsetWrapper", () => {
  it("carries the per-field metadata of the kept keys only", () => {
    const subset = subsetWrapper(WRAPPER, ["query", "tone"]);
    expect(Object.keys(subset!.schema.properties)).toEqual(["query", "tone"]);
    expect(subset!.ui_hints).toEqual({
      query: { placeholder: "Search…" },
      tone: { placeholder: "Neutral" },
    });
    expect(subset!.file_constraints).toEqual({ query: { accept: ".pdf" } });
    expect(subset!.property_order).toEqual(["query", "tone"]);
  });

  it("names the message field where it is kept", () => {
    const wrapper = { ...WRAPPER, message_field: "query" };
    expect(subsetWrapper(wrapper, ["query"])!.message_field).toBe("query");
    expect(subsetWrapper(wrapper, ["tone"])!).not.toHaveProperty("message_field");
  });

  it("drops `required` entries the subset does not contain", () => {
    // `folder` is required but lives in another section — keeping it would make
    // this form permanently invalid on a field it does not even render.
    expect(subsetWrapper(WRAPPER, ["query"])!.schema.required).toEqual(["query"]);
    expect(subsetWrapper(WRAPPER, ["limit"])!.schema.required).toBeUndefined();
  });

  it("keeps root definitions so a kept property can still resolve its `$ref`", () => {
    // Keywords the typed shape does not declare but real schemas carry.
    const rootKeywords = {
      $defs: { personne: { type: "object", properties: { nom: { type: "string" } } } },
      definitions: { legacy: { type: "string" } },
    };
    const wrapper: SchemaWrapper = {
      schema: {
        type: "object",
        ...rootKeywords,
        properties: { contact: { $ref: "#/$defs/personne" }, other: { type: "string" } },
        required: ["contact", "other"],
      },
    };
    const subset = subsetWrapper(wrapper, ["contact"])!;
    expect(subset.schema).toMatchObject(rootKeywords);
    expect(subset.schema.required).toEqual(["contact"]);
  });

  it("does not carry root constraints that may name dropped keys", () => {
    const constraints = {
      dependentRequired: { contact: ["other"] },
      allOf: [{ required: ["other"] }],
    };
    const wrapper: SchemaWrapper = {
      schema: {
        type: "object",
        ...constraints,
        properties: { contact: { type: "string" }, other: { type: "string" } },
        required: ["contact"],
      },
    };
    const subset = subsetWrapper(wrapper, ["contact"])!;
    expect(subset.schema).not.toHaveProperty("dependentRequired");
    expect(subset.schema).not.toHaveProperty("allOf");
    expect(subsetWrapper(wrapper, ["other"])!.schema.required).toBeUndefined();
  });

  it("returns null for an empty subset so the caller can skip the form", () => {
    expect(subsetWrapper(WRAPPER, [])).toBeNull();
    expect(subsetWrapper(WRAPPER, ["unknown"])).toBeNull();
    expect(subsetWrapper(undefined, ["query"])).toBeNull();
  });
});

describe("initialInputValues", () => {
  it("pre-fills the decided fields and asks nothing for the rest", () => {
    expect(initialInputValues(WRAPPER, settings({ values: { limit: 10 } }))).toEqual({
      folder: "inbox",
      limit: 10,
    });
  });

  it("lets the seed win over the stored value", () => {
    expect(
      initialInputValues(WRAPPER, settings({ values: { folder: "archive" } }), { folder: "spam" }),
    ).toEqual({ folder: "spam" });
  });

  it("drops a seeded value for a field locked since the seed was saved", () => {
    // A re-run or an old schedule row can carry one; sending it would 400.
    const seeded = initialInputValues(WRAPPER, settings({ locked_fields: ["folder"] }), {
      folder: "spam",
      query: "hello",
    });
    expect(seeded).toEqual({ query: "hello" });
  });
});

describe("storedInputValues", () => {
  // The run-with-options modal seeds from this ONCE and then lets the user
  // re-pin the version. Anything seeded here rides out as caller input — the
  // top precedence layer — so it must not carry a fact that belongs to the
  // version the modal happened to open on.
  it("omits the author default, leaving it to the selected version's schema", () => {
    // `folder` has `default: "inbox"` in WRAPPER and no stored value.
    expect(storedInputValues(settings({ values: { limit: 10 } }))).toEqual({ limit: 10 });
  });

  it("keeps the stored value, which is version-independent", () => {
    expect(storedInputValues(settings({ values: { folder: "archive" } }))).toEqual({
      folder: "archive",
    });
  });

  it("drops a stored value the caller is no longer allowed to set", () => {
    expect(
      storedInputValues(settings({ values: { folder: "archive" }, locked_fields: ["folder"] })),
    ).toEqual({});
  });
});

describe("hasInputFields", () => {
  it("is false for an absent or empty schema", () => {
    expect(hasInputFields(undefined)).toBe(false);
    expect(hasInputFields({ schema: { type: "object", properties: {} } })).toBe(false);
  });

  it("is true as soon as one property is declared", () => {
    expect(hasInputFields(WRAPPER)).toBe(true);
  });
});

describe("formatInputValue", () => {
  it("renders a string verbatim and everything else as JSON", () => {
    expect(formatInputValue("archive")).toBe("archive");
    expect(formatInputValue(10)).toBe("10");
    expect(formatInputValue(true)).toBe("true");
    expect(formatInputValue(["a", "b"])).toBe('["a","b"]');
  });

  it("marks the absence of a value rather than printing `undefined`", () => {
    expect(formatInputValue(undefined)).toBe("—");
  });
});

describe("changedInputValues", () => {
  /**
   * A launch form is seeded with what the layers below it resolve to; this is
   * the guard that stops that seed from being claimed — and therefore frozen —
   * by the layer that submits it. The schedule form is the caller that matters:
   * `package_schedules.input` outranks the editor's stored values forever.
   */
  it("drops a field the user never touched", () => {
    const s = settings({ values: { query: "invoices" } });
    // Exactly the seed the form starts from — nothing edited.
    const seed = initialInputValues(WRAPPER, s);
    expect(seed).toEqual({ folder: "inbox", query: "invoices" });
    expect(changedInputValues(WRAPPER, s, seed)).toEqual({});
  });

  it("keeps a field the user set to something else", () => {
    const s = settings({ values: { query: "invoices" } });
    expect(
      changedInputValues(WRAPPER, s, { ...initialInputValues(WRAPPER, s), query: "receipts" }),
    ).toEqual({ query: "receipts" });
  });

  it("keeps a field no layer decided yet, which the user filled in", () => {
    const s = settings();
    expect(changedInputValues(WRAPPER, s, { folder: "inbox", limit: 25 })).toEqual({ limit: 25 });
  });

  it("keeps a field the user set back to the author default over a stored value", () => {
    // Stored value says "archive"; the user re-picks the author's "inbox".
    // That IS a decision of this layer — layers 1+2 resolve to "archive".
    const s = settings({ values: { folder: "archive" } });
    expect(changedInputValues(WRAPPER, s, { folder: "inbox" })).toEqual({ folder: "inbox" });
  });

  it("lets a later change to the stored value reach a schedule that never set it", () => {
    // Save the schedule against today's stored value…
    const atSave = settings({ values: { query: "invoices" } });
    const frozen = changedInputValues(WRAPPER, atSave, initialInputValues(WRAPPER, atSave));
    expect(frozen).toEqual({});
    // …then the editor changes it. The server's layer merge (author → stored →
    // schedule) now yields the NEW value, because the schedule froze nothing.
    const atFire = settings({ values: { query: "receipts" } });
    expect({ ...resolvedInputDefaults(WRAPPER, atFire), ...frozen }).toEqual({
      folder: "inbox",
      query: "receipts",
    });
  });

  it("drops a locked field even when its value differs", () => {
    const s = settings({ values: { folder: "archive" }, locked_fields: ["folder"] });
    expect(changedInputValues(WRAPPER, s, { folder: "trash", limit: 5 })).toEqual({ limit: 5 });
  });

  describe("with non-primitive values", () => {
    const JSON_WRAPPER: SchemaWrapper = {
      schema: {
        type: "object",
        properties: {
          filters: { type: "object" },
          tags: { type: "array", items: { type: "string" } },
        },
      },
    };

    it("treats a structurally identical object as unchanged", () => {
      const s = settings({ values: { filters: { status: "open", labels: ["a", "b"] } } });
      // A fresh object with the same shape — the form re-creates it on render.
      expect(
        changedInputValues(JSON_WRAPPER, s, { filters: { status: "open", labels: ["a", "b"] } }),
      ).toEqual({});
    });

    it("keeps an object whose nested value differs", () => {
      const s = settings({ values: { filters: { status: "open", labels: ["a", "b"] } } });
      expect(
        changedInputValues(JSON_WRAPPER, s, { filters: { status: "open", labels: ["a", "c"] } }),
      ).toEqual({ filters: { status: "open", labels: ["a", "c"] } });
    });

    it("keeps an object that gained or lost a key", () => {
      const s = settings({ values: { filters: { status: "open" } } });
      expect(
        changedInputValues(JSON_WRAPPER, s, { filters: { status: "open", assignee: "me" } }),
      ).toEqual({ filters: { status: "open", assignee: "me" } });
      expect(changedInputValues(JSON_WRAPPER, s, { filters: {} })).toEqual({ filters: {} });
    });

    it("compares arrays by order and length, not by identity", () => {
      const s = settings({ values: { tags: ["a", "b"] } });
      expect(changedInputValues(JSON_WRAPPER, s, { tags: ["a", "b"] })).toEqual({});
      expect(changedInputValues(JSON_WRAPPER, s, { tags: ["b", "a"] })).toEqual({
        tags: ["b", "a"],
      });
      expect(changedInputValues(JSON_WRAPPER, s, { tags: ["a"] })).toEqual({ tags: ["a"] });
    });

    it("never confuses an array with an object", () => {
      const s = settings({ values: { tags: [] } });
      expect(changedInputValues(JSON_WRAPPER, s, { tags: {} })).toEqual({ tags: {} });
    });
  });
});

describe("launchInput", () => {
  const detailInput = {
    ...WRAPPER,
    values: { tone: "Formal" } as Record<string, unknown>,
    locked_fields: [],
    in_force: { values: { query: "from the organization", tone: "Formal" } },
  };

  it("reads the values in force: a field the organization fills, the space's own value winning", () => {
    const input = launchInput(detailInput);
    expect(input.values).toEqual({ query: "from the organization", tone: "Formal" });
    // A required field the organization fills is not asked at launch.
    expect(partitionInputFields(input, input).prompted).toEqual(["limit"]);
    expect(partitionInputFields(detailInput, detailInput).prompted).toContain("query");
    expect(initialInputValues(input, input)).toMatchObject({ query: "from the organization" });
  });

  it("is one object per detail, so a memoized partition holds", () => {
    expect(launchInput(detailInput)).toBe(launchInput(detailInput));
  });
});

describe("messageValues", () => {
  const file = { type: "string", format: "uri", contentMediaType: "application/pdf" } as const;
  const values = { period: "month", detailed: false };
  const input = {
    schema: {
      type: "object" as const,
      properties: {
        message: { type: "string" as const },
        client: { type: "string" as const },
        kind: { type: "string" as const, const: "invoice" },
        period: { type: "string" as const },
        detailed: { type: "boolean" as const },
        statement: file,
        invoices: { type: "array" as const, items: file },
      },
      required: ["message", "client", "kind"],
    },
    message_field: "message",
    locked_fields: [],
    values,
    in_force: { values, sources: { period: "space", detailed: "space" } },
  };
  const fields = messageFields(input, "message");
  const { asked } = fields;
  const given = (content: Partial<Parameters<typeof messageValues>[2]>, read = true) =>
    messageValues(
      read ? input : undefined,
      { text: "message", asked: read ? asked : [] },
      { message: "", files: [], filled: {}, settings: {}, ...content },
    );

  it("sends a text alone, trimmed, under the message field", () => {
    expect(given({ message: "  Go on\n" })).toEqual({ message: "Go on" });
  });

  it("sends each file that is up under its field, a list where the field takes several, and no empty text", () => {
    const files = [
      { field: "statement", uri: "upload://s" },
      { field: "invoices", uri: "upload://a" },
      { field: "invoices" },
      { field: "invoices", uri: "upload://b" },
    ];
    const sent = given({ message: " ", files });
    expect(sent).toEqual({ statement: "upload://s", invoices: ["upload://a", "upload://b"] });
    expect(sent).not.toHaveProperty("message");
    expect(given({ files: files.slice(1, 2) })).toEqual({ invoices: ["upload://a"] });
  });

  it("is given only what the input still takes, and no emptied setting", () => {
    const gone = { field: "contract", uri: "upload://c" };
    const kept = { field: "statement", uri: "upload://s" };
    const prepared = {
      files: [gone, kept],
      settings: { period: "year", detailed: undefined, tone: "formal", statement: "x" },
    };
    expect(takenByInput(fields, prepared)).toEqual({ files: [kept], settings: { period: "year" } });
    // Nothing says what an unread input takes.
    expect(takenByInput(undefined, prepared)).toEqual({
      files: [gone, kept],
      settings: { period: "year", tone: "formal", statement: "x" },
    });
  });

  it("sends the settings that differ from the value in force, and no other", () => {
    expect(given({ message: "Go on", settings: { period: "year", detailed: false } })).toEqual({
      message: "Go on",
      period: "year",
    });
  });

  it("sends a required field as its form or the person fills it, the person first", () => {
    expect(asked).toEqual(["client", "kind"]);
    const filled = { client: "Acme", kind: "invoice", period: "week" };
    expect(given({ message: "Go on", filled })).toEqual({
      message: "Go on",
      client: "Acme",
      kind: "invoice",
    });
    expect(given({ filled, settings: { client: "Globex" } })).toEqual({
      client: "Globex",
      kind: "invoice",
    });
  });

  it("sends what was set as it is while the agent's input is not read", () => {
    const content = {
      message: "Go on",
      settings: { period: "month" },
      files: [{ field: "statement", uri: "upload://s" }],
    };
    expect(given(content, false)).toEqual({
      message: "Go on",
      period: "month",
      statement: "upload://s",
    });
  });
});

describe("toggleInputLock", () => {
  const inherited = { city: "Lyon", tags: ["a", "b"] };
  const empty = { values: {}, locked_fields: [] };

  it("pins the organization's value on the field it locks", () => {
    expect(toggleInputLock(empty, "city", true, { saved: {}, inherited })).toEqual({
      values: { city: "Lyon" },
      locked_fields: ["city"],
    });
  });

  it("gives the field back to the organization on unlock, structurally equal values included", () => {
    for (const key of ["city", "tags"]) {
      const locked = toggleInputLock(empty, key, true, { saved: {}, inherited });
      expect(toggleInputLock(locked, key, false, { saved: {}, inherited })).toEqual(empty);
    }
  });

  it("keeps a value the space edited, or one it saved, on unlock", () => {
    const edited = { values: { city: "Paris" }, locked_fields: ["city"] };
    expect(toggleInputLock(edited, "city", false, { saved: {}, inherited }).values).toEqual({
      city: "Paris",
    });
    const pinned = { values: { city: "Lyon" }, locked_fields: ["city"] };
    expect(
      toggleInputLock(pinned, "city", false, { saved: { city: "Lyon" }, inherited }).values,
    ).toEqual({ city: "Lyon" });
  });

  it("keeps the space's own value when it locks one", () => {
    const own = { values: { city: "Paris" }, locked_fields: [] };
    expect(toggleInputLock(own, "city", true, { saved: {}, inherited }).values).toEqual({
      city: "Paris",
    });
  });
});

describe("inputValuesPatch", () => {
  it("sends a changed or added field its value, a removed one null, an unchanged one nothing", () => {
    expect(
      inputValuesPatch(
        { city: "Lyon", tone: "Formel", tags: ["a"] },
        { tone: "Direct", tags: ["a"], lang: "fr" },
      ),
    ).toEqual({ city: null, tone: "Direct", lang: "fr" });
  });
});
