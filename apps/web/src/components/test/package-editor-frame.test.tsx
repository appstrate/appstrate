// SPDX-License-Identifier: Apache-2.0

/**
 * While a save is in flight the form takes no input: a
 * keystroke made then would land after the state the save sends.
 */

import type { ReactNode } from "react";
import { afterAll, describe, expect, it } from "bun:test";
import type { PackageEditor } from "../package-editor/use-package-editor.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

// The frame's manifest editor loads the theme store, which reads the system theme
// and tags the root element at module init; the auth client reads the origin.
installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
// Loaded before the stub: it injects its stylesheet when it sees a document.
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    querySelector: () => null,
  },
});
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
});

const { i18nReady } = await import("../../i18n.ts");
const { render } = await import("../../test/render.tsx");
const { PackageEditorFrame } = await import("../package-editor/package-editor-frame.tsx");

await i18nReady;

function frame(isPending: boolean, readOnly?: ReactNode) {
  // Only what the editing frame reads; the rest of the editor is the hook's.
  const editor = {
    type: "agent",
    packageId: "@scope/agent",
    state: { manifest: {} },
    activeTab: "general",
    error: null,
    isPending,
    isDirty: true,
    blocker: { state: "unblocked" },
  } as unknown as PackageEditor;
  return render(
    <PackageEditorFrame
      editor={editor}
      tabs={[{ id: "general", label: "Général" }]}
      readOnly={readOnly}
    >
      <input name="description" />
    </PackageEditorFrame>,
  );
}

describe("PackageEditorFrame editing", () => {
  it("makes the form inert while saving", () => {
    expect(frame(true)).toMatch(/<div[^>]*inert=""[^>]*aria-busy="true"[^>]*><input/);
  });

  it("CONTROL: leaves it editable otherwise", () => {
    expect(frame(false)).not.toContain("inert");
  });
});

describe("PackageEditorFrame read, not edited", () => {
  const notice = <p data-testid="read-only-notice">Votre rôle ne permet pas de modifier</p>;

  it("draws the same sections disabled, under the notice, with no save bar", () => {
    const html = frame(false, notice);
    expect(html).toContain('data-testid="read-only-notice"');
    expect(html).toMatch(/<fieldset disabled=""[^>]*><input name="description"/);
    expect(html).not.toContain(">Enregistrer<");
  });

  it("CONTROL: an editor offers its save bar and no disabled fieldset", () => {
    const html = frame(false);
    expect(html).not.toContain("<fieldset");
    expect(html).toContain(">Enregistrer<");
  });
});
