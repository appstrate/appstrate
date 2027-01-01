// SPDX-License-Identifier: Apache-2.0

/**
 * The strings the design system renders by itself — a JSON-Schema form's validation messages, what
 * refuses a file, the copy button — follow the active language.
 *
 * `@appstrate/ui/schema-form` is deliberately NOT imported here: the SPA loads it through
 * `lazy()`, and a suite that resolves the module eagerly changes what every later suite of the
 * run renders for it (`agent-input-form.test.tsx` asserts on the Suspense fallback).
 */

import { describe, expect, it } from "bun:test";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { refusalText, type FileRefusal } from "@appstrate/ui/files/refusals";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { useSchemaFormLabels } from "../../hooks/use-schema-form-labels.ts";
import { useWords } from "../../hooks/use-words.ts";
import { TranslatedUiLabels } from "../translated-ui-labels.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

/** Prints what the form would show for one failed Ajv keyword. */
function ValidationMessage({ keyword, params }: { keyword: string; params: object }) {
  const message = useSchemaFormLabels().validationError(keyword, { ...params });
  return <p>{message ?? "(Ajv's own message)"}</p>;
}

function Refusal({ refusal }: { refusal: FileRefusal }) {
  return <p>{refusalText(refusal, useWords("settings", "common"))}</p>;
}

describe("a refused file in French", () => {
  it.each<[FileRefusal, string]>([
    [{ kind: "type", accept: "application/pdf,.pdf" }, "Formats acceptés : .pdf"],
    [{ kind: "size", max: 2048 }, "Trop volumineux : 2,0 Ko maximum"],
    [{ kind: "empty" }, "Ce fichier est vide."],
    [{ kind: "count", max: 1 }, "Maximum 1 fichier"],
    [{ kind: "count", max: 2 }, "Maximum 2 fichiers"],
    [{ kind: "failed", message: "Failed to fetch" }, "Échec du téléversement."],
    [
      { kind: "failed", code: "storage_limit_exceeded", message: "no" },
      "Stockage insuffisant pour cette organisation.",
    ],
    [
      { kind: "failed", code: "unauthorized", message: "no session" },
      "Authentification refusée : no session",
    ],
  ])("has its sentence for %j", (refusal, sentence) => {
    expect(render(<Refusal refusal={refusal} />)).toBe(`<p>${sentence}</p>`);
  });
});

describe("SchemaForm in French", () => {
  it("translates a failed keyword with its Ajv params", () => {
    expect(render(<ValidationMessage keyword="type" params={{ type: "number" }} />)).toContain(
      "La valeur n'a pas le type attendu.",
    );
    expect(render(<ValidationMessage keyword="minLength" params={{ limit: 3 }} />)).toContain(
      "Saisissez au moins 3 caractères.",
    );
    expect(render(<ValidationMessage keyword="minLength" params={{ limit: 1 }} />)).toContain(
      "Saisissez au moins 1 caractère.",
    );
  });

  it("leaves a keyword it has no sentence for to Ajv", () => {
    expect(render(<ValidationMessage keyword="dependentRequired" params={{}} />)).toContain(
      "(Ajv's own message)",
    );
  });
});

describe("design-system chrome in French", () => {
  it("labels the copy button", () => {
    const html = render(
      <TranslatedUiLabels>
        <CopyButton value="x" />
      </TranslatedUiLabels>,
    );
    expect(html).toContain(i18n.t("common:btn.copy"));
  });
});
