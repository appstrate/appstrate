// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the local input pipeline: `resolveLocalMessage`, which judges
 * `--message` — then `resolveLocalInput` — layers 1-2 a LOCAL `appstrate run`
 * applies underneath the caller's `--input` / `--input-file` — and
 * `validateLocalInput`, the schema gate that runs on its result.
 *
 * The platform resolves `manifest.input.schema` defaults and the
 * per-space stored values on every run, so a local run of the same
 * agent must resolve them too or it executes with different parameters than
 * the dashboard would. Layers 3-4 (schedule values, caller input on a
 * platform run) deliberately have no equivalent: the server owns that chain.
 */

import { describe, it, expect } from "bun:test";
import type { Bundle } from "@appstrate/afps-runtime/bundle";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import {
  resolveLocalInput,
  resolveLocalMessage,
  validateLocalInput,
  LockedInputFieldError,
} from "../src/commands/run/input.ts";
import { createMemoryIO } from "./helpers/memory-io.ts";
import { CommandExit } from "../src/lib/io.ts";

/**
 * Minimal Bundle fixture — only the root package's `manifest.input.schema` and
 * its message declaration are read. Same shortcut as
 * `run-report-source.test.ts`; the rest of the Bundle shape is irrelevant.
 */
function makeBundle(input?: unknown, message?: unknown): Bundle {
  const root = "@scope/agent@1.0.0";
  const manifest: Record<string, unknown> = {
    name: "@scope/agent",
    version: "1.0.0",
    type: "agent",
    schema_version: "0.1",
    ...(input !== undefined ? { input } : {}),
    ...(message !== undefined ? { _meta: { "dev.appstrate/interaction": { message } } } : {}),
  };
  return {
    version: "1.0",
    root,
    integrity: "sha256-test",
    packages: new Map([[root, { identity: root, manifest, files: new Map(), integrity: "" }]]),
  } as unknown as Bundle;
}

const TONE_BUNDLE = makeBundle({
  schema: { type: "object", properties: { tone: { type: "string", default: "neutral" } } },
});

describe("resolveLocalMessage", () => {
  const FIELDS = {
    schema: { type: "object", properties: { tone: { type: "string" }, lang: { type: "string" } } },
  };

  it("gives the text as it was written", () => {
    const text = "  Sort my inbox.\n\n";
    expect(resolveLocalMessage(makeBundle(undefined, {}), text)).toBe(text);
  });

  it("gives none for an agent that requires none, a blank text being none", () => {
    for (const bundle of [makeBundle(undefined, {}), makeBundle(undefined)]) {
      expect(resolveLocalMessage(bundle, undefined)).toBeUndefined();
      expect(resolveLocalMessage(bundle, " \n")).toBeUndefined();
    }
  });

  it("refuses to start an agent that requires a message without one", () => {
    const bundle = makeBundle(undefined, { required: true });
    for (const text of [undefined, " \n"]) {
      expect(() => resolveLocalMessage(bundle, text)).toThrow(
        /^Agent '@scope\/agent' needs a message to start: pass --message <text>\.$/,
      );
    }
  });

  it("refuses a message to an agent that takes none, naming the parameters it can be given", () => {
    const stored = { values: { lang: "fr" }, lockedFields: ["lang"] };
    expect(() => resolveLocalMessage(makeBundle(FIELDS), "Hello")).toThrow(
      /takes no message: drop --message, and give its parameters \(tone, lang\) with --input\.$/,
    );
    expect(() => resolveLocalMessage(makeBundle(FIELDS), "Hello", stored)).toThrow("(tone)");
    expect(() => resolveLocalMessage(makeBundle(undefined), "Hello")).toThrow(
      /takes no message, and no parameter either: drop --message\.$/,
    );
  });

  it("refuses a message over the limit, counted in UTF-8 bytes", () => {
    const bundle = makeBundle(undefined, {});
    const longest = "é".repeat(AGENT_MESSAGE_MAX_BYTES / 2);
    expect(resolveLocalMessage(bundle, longest)).toBe(longest);
    expect(() => resolveLocalMessage(bundle, `${longest}.`)).toThrow(
      `takes a message of ${AGENT_MESSAGE_MAX_BYTES} bytes at most in UTF-8: shorten --message.`,
    );
  });
});

describe("resolveLocalInput", () => {
  it("applies the author default when the caller supplied nothing", () => {
    expect(resolveLocalInput(TONE_BUNDLE, {})).toEqual({ tone: "neutral" });
  });

  it("lets the caller's value win over the author default", () => {
    expect(resolveLocalInput(TONE_BUNDLE, { tone: "formal" })).toEqual({ tone: "formal" });
  });

  it("lets an explicit null / empty string from the caller win", () => {
    expect(resolveLocalInput(TONE_BUNDLE, { tone: null })).toEqual({ tone: null });
    expect(resolveLocalInput(TONE_BUNDLE, { tone: "" })).toEqual({ tone: "" });
  });

  it("keeps caller keys the schema does not declare", () => {
    expect(resolveLocalInput(TONE_BUNDLE, { extra: 1 })).toEqual({ tone: "neutral", extra: 1 });
  });

  it("returns the caller input unchanged when the agent declares no input schema", () => {
    const bundle = makeBundle(undefined);
    expect(resolveLocalInput(bundle, { topic: "weekly" })).toEqual({ topic: "weekly" });
  });

  it("returns the caller input unchanged when `input` carries no schema", () => {
    const bundle = makeBundle({ ui_hints: {} });
    expect(resolveLocalInput(bundle, { topic: "weekly" })).toEqual({ topic: "weekly" });
  });

  // Platform parity: a declared property with no `default` stays ABSENT, it
  // is not materialised as `null`. The platform's `resolveEffectiveInput`
  // does the same, so the same bundle run locally and on a platform receives
  // the same parameters — and the bundle's own `required` check sees a
  // missing value as missing.
  it("leaves a declared property that has no default absent", () => {
    const bundle = makeBundle({
      schema: {
        type: "object",
        properties: { tone: { type: "string", default: "neutral" }, urgency: { type: "string" } },
      },
    });
    expect(resolveLocalInput(bundle, {})).toEqual({ tone: "neutral" });
  });
});

/**
 * Layer 2 — `space_packages.input_settings`, delivered by the
 * `run-config` endpoint. Present only for `appstrate run @scope/agent`
 * (a REMOTE package installed in a space); a bundle read off disk
 * has no space row behind it and passes `undefined`.
 */
describe("resolveLocalInput — stored input layer (remote package)", () => {
  const STORED = { values: { tone: "brisk" }, lockedFields: [] as string[] };

  it("inherits the editor's stored value over the author default", () => {
    expect(resolveLocalInput(TONE_BUNDLE, {}, STORED)).toEqual({ tone: "brisk" });
  });

  it("lets the caller's input beat the stored value", () => {
    expect(resolveLocalInput(TONE_BUNDLE, { tone: "formal" }, STORED)).toEqual({ tone: "formal" });
  });

  it("keeps the author default for a property the editor did not store", () => {
    const bundle = makeBundle({
      schema: {
        type: "object",
        properties: {
          tone: { type: "string", default: "neutral" },
          dry_run: { type: "boolean", default: false },
        },
      },
    });
    expect(resolveLocalInput(bundle, {}, STORED)).toEqual({ tone: "brisk", dry_run: false });
  });

  it("applies stored values even when the agent declares no input schema", () => {
    expect(resolveLocalInput(makeBundle(undefined), {}, STORED)).toEqual({ tone: "brisk" });
  });

  it("refuses a caller value naming a locked field, naming the field", () => {
    const stored = { values: { dry_run: true }, lockedFields: ["dry_run"] };
    const bundle = makeBundle({
      schema: { type: "object", properties: { dry_run: { type: "boolean" } } },
    });
    expect(() => resolveLocalInput(bundle, { dry_run: false }, stored)).toThrow(
      LockedInputFieldError,
    );
    try {
      resolveLocalInput(bundle, { dry_run: false }, stored);
      throw new Error("expected a LockedInputFieldError");
    } catch (err) {
      expect(err).toBeInstanceOf(LockedInputFieldError);
      expect((err as LockedInputFieldError).field).toBe("dry_run");
      expect((err as Error).message).toContain("dry_run");
    }
  });

  it("applies the locked field's stored value when the caller leaves it alone", () => {
    const stored = { values: { dry_run: true }, lockedFields: ["dry_run"] };
    const bundle = makeBundle({
      schema: {
        type: "object",
        properties: { dry_run: { type: "boolean", default: false }, tone: { type: "string" } },
      },
    });
    expect(resolveLocalInput(bundle, { tone: "formal" }, stored)).toEqual({
      dry_run: true,
      tone: "formal",
    });
  });

  it("leaves a local bundle path (no stored layer) on author defaults only", () => {
    // `appstrate run ./dir` has no space row — nothing is inherited and
    // no lock can apply, so the pre-existing behaviour is unchanged.
    expect(resolveLocalInput(TONE_BUNDLE, { extra: 1 }, undefined)).toEqual({
      tone: "neutral",
      extra: 1,
    });
  });
});

/**
 * The gate that pairs with the resolver.
 *
 * The platform validates on every launch path (`resolveParameters` follows
 * `resolveEffectiveInput` with `validateInput`). A local run never reaches it, so the CLI has to
 * run the same check itself or `appstrate run --local` succeeds on an input
 * the dashboard would reject — nothing downstream enforces `required`, the
 * runtime only prints the word next to the field in the platform prompt.
 *
 * `validateLocalInput` exits the process on failure, so every test here
 * injects its own `createMemoryIO()` sink: no global stream or
 * `process.exit` is touched (the pattern issue #1180 retired), and the exit
 * arrives as the shared `CommandExit` carrying the code.
 */
describe("validateLocalInput", () => {
  const REQUIRED_BUNDLE = makeBundle({
    schema: {
      type: "object",
      properties: { topic: { type: "string" }, tone: { type: "string", default: "neutral" } },
      required: ["topic"],
    },
  });

  it("accepts a resolved input that satisfies the schema", () => {
    const { io, stdout, stderr } = createMemoryIO();
    expect(() =>
      validateLocalInput(REQUIRED_BUNDLE, { topic: "weekly", tone: "neutral" }, io),
    ).not.toThrow();
    expect(stdout()).toBe("");
    expect(stderr()).toBe("");
  });

  it("exits non-zero naming the required field no layer answered", () => {
    const { io, stdout } = createMemoryIO();
    // What `resolveLocalInput` produces for this bundle when the caller
    // passes nothing: the author default for `tone`, and `topic` absent.
    const resolved = resolveLocalInput(REQUIRED_BUNDLE, {});
    expect(resolved).toEqual({ tone: "neutral" });
    try {
      validateLocalInput(REQUIRED_BUNDLE, resolved, io);
      throw new Error("expected validateLocalInput to exit");
    } catch (err) {
      expect(err).toBeInstanceOf(CommandExit);
      expect((err as CommandExit).code).toBe(1);
    }
    expect(stdout()).toContain("topic");
  });

  it("exits non-zero naming the required file field that names no file", () => {
    const bundle = makeBundle({
      schema: {
        type: "object",
        properties: {
          contract: { type: "string", format: "uri", contentMediaType: "application/pdf" },
        },
        required: ["contract"],
      },
    });
    const { io, stdout } = createMemoryIO();
    validateLocalInput(bundle, { contract: "data:application/pdf;base64,AA==" }, io);
    expect(() => validateLocalInput(bundle, {}, io)).toThrow(CommandExit);
    expect(stdout()).toContain("contract");
  });

  it("refuses an empty required file list even without minItems", () => {
    const file = { type: "string", format: "uri", contentMediaType: "application/pdf" };
    const bundle = makeBundle({
      schema: {
        type: "object",
        properties: { contracts: { type: "array", items: file } },
        required: ["contracts"],
      },
    });
    const { io, stdout } = createMemoryIO();
    const resolved = resolveLocalInput(bundle, { contracts: [] });
    expect(() => validateLocalInput(bundle, resolved, io)).toThrow(CommandExit);
    expect(stdout()).toContain("contracts: takes a file, and none is given");
  });

  it("exits non-zero naming a field whose value violates the schema", () => {
    const bundle = makeBundle({
      schema: {
        type: "object",
        properties: { tone: { type: "string", enum: ["neutral", "formal"] } },
      },
    });
    const { io, stdout } = createMemoryIO();
    try {
      validateLocalInput(bundle, { tone: "shouty" }, io);
      throw new Error("expected validateLocalInput to exit");
    } catch (err) {
      expect(err).toBeInstanceOf(CommandExit);
      expect((err as CommandExit).code).toBe(1);
    }
    expect(stdout()).toContain("tone");
  });

  it("validates the RESOLVED value, not the caller's raw input", () => {
    // `topic` is required and the caller supplies nothing — but the author
    // default answers it, exactly as it would on the platform. Validating
    // the raw caller input here would reject a run the dashboard accepts.
    const bundle = makeBundle({
      schema: {
        type: "object",
        properties: { topic: { type: "string", default: "weekly" } },
        required: ["topic"],
      },
    });
    const { io } = createMemoryIO();
    expect(() => validateLocalInput(bundle, resolveLocalInput(bundle, {}), io)).not.toThrow();
  });

  it("accepts anything when the agent declares no input schema", () => {
    const { io, stdout } = createMemoryIO();
    expect(() => validateLocalInput(makeBundle(undefined), { anything: 1 }, io)).not.toThrow();
    expect(() =>
      validateLocalInput(makeBundle({ ui_hints: {} }), { anything: 1 }, io),
    ).not.toThrow();
    expect(stdout()).toBe("");
  });

  it("accepts a caller key the schema does not declare", () => {
    // `resolveLocalInput` deliberately keeps undeclared caller keys, so the
    // gate must not reject them under a schema that stays open.
    const { io } = createMemoryIO();
    expect(() => validateLocalInput(TONE_BUNDLE, { tone: "formal", extra: 1 }, io)).not.toThrow();
  });
});
