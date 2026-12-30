// SPDX-License-Identifier: Apache-2.0

/**
 * The strings the design system renders by itself — a JSON-Schema form's validation messages,
 * the copy button — follow the active language instead of staying in the
 * package's English defaults.
 *
 * `@appstrate/ui/schema-form` is deliberately NOT imported here: the SPA loads it through
 * `lazy()`, and a suite that resolves the module eagerly changes what every later suite of the
 * run renders for it (`agent-input-form.test.tsx` asserts on the Suspense fallback).
 */

import { describe, expect, it } from "bun:test";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { useSchemaFormLabels } from "../../hooks/use-schema-form-labels.ts";
import { TranslatedUiLabels } from "../translated-ui-labels.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

/** Prints what the form would show for one failed Ajv keyword. */
function ValidationMessage({ keyword, params }: { keyword: string; params: object }) {
  const message = useSchemaFormLabels().validationError(keyword, { ...params });
  return <p>{message ?? "(Ajv's own message)"}</p>;
}

/** Prints what the form says of the files a field takes, and of one it refuses. */
function FileFormats({ accept }: { accept: string }) {
  const { formats, extError } = useSchemaFormLabels();
  return <p>{`${formats(accept)} | ${extError("a.png", accept)}`}</p>;
}

describe("SchemaForm in French", () => {
  it.each([
    ["application/pdf,.pdf", ".pdf"],
    [".pdf,image/*", ".pdf, image/*"],
    ["text/*,.txt", "text/*, .txt"],
    ["application/pdf", "application/pdf"],
  ])("names the formats of %s as %s", (accept, read) => {
    const html = render(<FileFormats accept={accept} />);
    expect(html).toContain(`Formats : ${read} |`);
    expect(html).toContain(`(accepté: ${read})`);
  });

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
