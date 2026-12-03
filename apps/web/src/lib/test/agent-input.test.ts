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
import { resolvedInputDefaults, type AgentInputSettings } from "@appstrate/core/input-resolution";
import {
  formatInputValue,
  hasInputFields,
  initialInputValues,
  changedInputValues,
  settingFieldWrapper,
  storedInputValues,
  subsetWrapper,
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

describe("settingFieldWrapper", () => {
  it("keeps the one field, without required", () => {
    const field = settingFieldWrapper(WRAPPER, "query")!;
    expect(Object.keys(field.schema.properties)).toEqual(["query"]);
    expect(field.schema.required).toBeUndefined();
    expect(field.ui_hints).toEqual({ query: { placeholder: "Search…" } });
  });

  it("shows the given placeholder in place of the author's", () => {
    expect(settingFieldWrapper(WRAPPER, "query", "Paris")!.ui_hints).toEqual({
      query: { placeholder: "Paris" },
    });
    expect(settingFieldWrapper(WRAPPER, "limit", "10")!.ui_hints).toEqual({
      limit: { placeholder: "10" },
    });
  });

  it("is null for a field the wrapper does not have", () => {
    expect(settingFieldWrapper(WRAPPER, "unknown", "x")).toBeNull();
  });
});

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
