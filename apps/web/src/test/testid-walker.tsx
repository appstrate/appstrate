// SPDX-License-Identifier: Apache-2.0

/**
 * Reads the controls of a component without a DOM: a test walks its element tree, expanding
 * every function component it meets, and keeps each element carrying a `data-testid` with its
 * props (the handlers included). Call it inside a component render (they use hooks).
 */

import { isValidElement, type ReactElement, type ReactNode } from "react";

export type TestIdProps = Record<string, unknown> & {
  disabled?: boolean;
  onSelect?: (e: { preventDefault: () => void }) => void;
};

/** Every element carrying a `data-testid`, by test id, with its props; an inner one wins. */
export function elementsByTestId(root: ReactNode): Map<string, TestIdProps> {
  const items = new Map<string, TestIdProps>();
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isValidElement<Record<string, unknown>>(node)) return;
    // A component of ours is read through what it renders, kept under its own test id when it
    // renders none (a select root draws no element); library primitives (forwardRef objects) are
    // read through their children.
    const id = node.props["data-testid"];
    if (typeof id === "string") items.set(id, node.props);
    if (typeof node.type === "function") {
      return walk((node.type as (props: unknown) => ReactNode)(node.props));
    }
    walk(node.props.children as ReactNode);
  };
  walk(root);
  return items;
}

/** Every string rendered literally in an element tree. */
export function textsOf(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(textsOf);
  if (!isValidElement<{ children?: unknown }>(node)) return [];
  return textsOf(node.props.children);
}

/** The first element of an element tree `match` accepts, children read as written (no expansion). */
export function findElement<P = Record<string, unknown>>(
  node: unknown,
  match: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<P> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement<P>(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (match(node)) return node as unknown as ReactElement<P>;
  return findElement<P>(node.props.children, match);
}
