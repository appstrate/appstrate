// SPDX-License-Identifier: Apache-2.0

/**
 * `openapi-typescript` on TypeScript 7.
 *
 * The package builds its output with the compiler API of TypeScript 5
 * (`ts.factory`, `ts.createPrinter`), which TypeScript 7 replaced with
 * `typescript/ast/factory` and an out-of-process printer. This module hands it
 * the few names it uses, mapped onto the new API, as its `typescript`.
 *
 * Only what our options reach is mapped: anything else fails as `undefined is
 * not a function`, and `verify:api-types` compares the output byte for byte.
 * Delete this file once the package accepts TypeScript 7.
 */

import { API } from "typescript/async";
import {
  SyntaxKind,
  TokenFlags,
  type Node,
  type SourceFile,
  type Statement,
  type TypeNode,
} from "typescript/ast";
import * as nodes from "typescript/ast/factory";
import * as is from "typescript/ast/is";

const api = new API();
const context = api.printer.createEmitContext();

/**
 * A node as TypeScript 5 shaped it. TypeScript 7 nodes share one class that
 * declares every child as a getter, so `"literal" in node` is always true, no
 * child can be assigned, and two of them changed name.
 */
function asTypeScript5<T extends Node>(node: T): T {
  return new Proxy(node, {
    has: (target, key) => Reflect.get(target, key) !== undefined,
    get: (target, key) => {
      if (key === "questionToken") return Reflect.get(target, "postfixToken");
      if (key === "escapedText") return Reflect.get(target, "text");
      return Reflect.get(target, key);
    },
    set: (target, key, value) => Reflect.defineProperty(target, key, { value, configurable: true }),
  });
}

/** `nodes[name]`, taking a plain string where TypeScript 5 did. */
const named =
  <A extends unknown[], R>(create: (...args: A) => R, at: number) =>
  (...args: unknown[]): R =>
    create(
      ...(args.map((arg, i) =>
        i === at && typeof arg === "string" ? nodes.createIdentifier(arg) : arg,
      ) as A),
    );

const mapped = {
  ...nodes,
  // The package writes a string literal type as an identifier whose text is
  // already quoted, which the new printer refuses where a type goes.
  createIdentifier: (text: string) =>
    text.startsWith('"')
      ? nodes.createLiteralTypeNode(nodes.createIdentifier(text))
      : nodes.createIdentifier(text),
  createFalse: () => nodes.createKeywordExpression(SyntaxKind.FalseKeyword),
  createTrue: () => nodes.createKeywordExpression(SyntaxKind.TrueKeyword),
  createNull: () => nodes.createKeywordExpression(SyntaxKind.NullKeyword),
  createModifier: nodes.createToken,
  createStringLiteral: (text: string) => nodes.createStringLiteral(text, TokenFlags.None),
  createNumericLiteral: (value: string | number) =>
    nodes.createNumericLiteral(String(value), TokenFlags.None),
  createIndexSignature: nodes.createIndexSignatureDeclaration,
  createPropertySignature: named(nodes.createPropertySignatureDeclaration, 1),
  createTypeReferenceNode: named(nodes.createTypeReferenceNode, 0) as (
    name: string,
    args?: readonly TypeNode[],
  ) => TypeNode,
  createTypeAliasDeclaration: named(nodes.createTypeAliasDeclaration, 1),
  createInterfaceDeclaration: named(nodes.createInterfaceDeclaration, 1),
  createParameterDeclaration: named(nodes.createParameterDeclaration, 2),
};

export const factory = Object.fromEntries(
  Object.entries(mapped).map(([name, create]) => [
    name,
    (...args: unknown[]) => {
      const made = (create as (...args: unknown[]) => unknown)(...args);
      return Array.isArray(made) ? made : asTypeScript5(made as Node);
    },
  ]),
) as unknown as typeof mapped;

Bun.plugin({
  name: "openapi-typescript-on-typescript-7",
  setup(build) {
    build.module("typescript", () => ({
      loader: "object",
      exports: {
        default: {
          ...is,
          factory,
          SyntaxKind,
          addSyntheticLeadingComment: (
            node: Node,
            kind: SyntaxKind.SingleLineCommentTrivia | SyntaxKind.MultiLineCommentTrivia,
            text: string,
            hasTrailingNewLine = false,
          ) => context.addSyntheticLeadingComment(node, kind, text, hasTrailingNewLine, false),
        },
      },
    }));
  },
});

export const { default: openapiTS } = await import("openapi-typescript");

/** The package's `astToString`, whose printer is synchronous where the new one is not. */
export async function astToString(statements: readonly Statement[]): Promise<string> {
  const file = "/openapi-ts.ts";
  return api.printer.printFile(
    nodes.createSourceFile(
      statements,
      nodes.createToken(SyntaxKind.EndOfFile),
      "",
      file as SourceFile["fileName"],
      file as SourceFile["path"],
    ),
    { emitContext: context },
  );
}
