// SPDX-License-Identifier: Apache-2.0

/**
 * The repo's own oxlint rules. `no-restricted-syntax` is ESLint's: oxlint has no
 * native version, and its plugin API visits by esquery selector, so each entry
 * of the options is one visitor.
 */

export interface RestrictedSyntax {
  selector: string;
  message: string;
}

interface RuleContext {
  options: readonly unknown[];
  report(diagnostic: { node: unknown; message: string }): void;
}

const plugin = {
  meta: { name: "appstrate" },
  rules: {
    "no-restricted-syntax": {
      meta: {
        type: "suggestion",
        schema: {
          type: "array",
          items: {
            type: "object",
            properties: { selector: { type: "string" }, message: { type: "string" } },
            required: ["selector", "message"],
            additionalProperties: false,
          },
          minItems: 1,
        },
      },
      create: (context: RuleContext) =>
        Object.fromEntries(
          (context.options as RestrictedSyntax[]).map(({ selector, message }) => [
            selector,
            (node: unknown) => context.report({ node, message }),
          ]),
        ),
    },
  },
};

export default plugin;
