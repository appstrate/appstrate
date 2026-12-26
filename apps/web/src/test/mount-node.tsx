// SPDX-License-Identifier: Apache-2.0

/**
 * A component mounted for real on the plain document (`installPlainDocument`), for what a static
 * render cannot reach: presses, typing, reads that answer. Nothing here waits for a read: each
 * suite settles as its own needs ask.
 */

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { QueryClientProvider } from "@tanstack/react-query";
import i18n from "../i18n.ts";
import { memberSpaceClient } from "./space-context.ts";

type Drawn = HTMLElement & Record<string, unknown> & { attributes: ReadonlyMap<string, string> };

/** Every element under `at`. */
export function elementsOf(at: HTMLElement): Drawn[] {
  return [...(at.childNodes as unknown as Drawn[])].flatMap((node) =>
    node.nodeType === 1 ? [node, ...elementsOf(node)] : [],
  );
}

export const nameOf = (node: Drawn) => node.attributes.get("aria-label") ?? node.textContent ?? "";

/** What React runs: the plain document dispatches nothing. */
const propsOf = (node: Drawn) =>
  node[Object.keys(node).find((key) => key.startsWith("__reactProps$"))!] as Record<
    "onClick" | "onChange",
    (event: object) => void
  >;

interface Fiber {
  type: unknown;
  memoizedProps: unknown;
  child: Fiber | null;
  sibling: Fiber | null;
}

/** What every `Component` under `at` was last given, a closed menu's or dialog's included. */
function givenTo<P>(at: HTMLElement, component: (props: P) => ReactNode): P[] {
  const given: P[] = [];
  const visit = (fiber: Fiber | null) => {
    for (let now = fiber; now; now = now.sibling) {
      if (now.type === component) given.push(now.memoizedProps as P);
      visit(now.child);
    }
  };
  const key = Object.keys(at).find((name) => name.startsWith("__reactContainer$"))!;
  const root = (at as unknown as Record<string, { stateNode: { current: Fiber } }>)[key]!;
  visit(root.stateNode.current);
  return given;
}

/** What an open dialog asks of the plain document besides: nothing to find in it, nothing to focus. */
function admitDialogs(at: HTMLElement) {
  const node = Object.getPrototypeOf(at) as object;
  if (!("children" in node)) {
    Object.defineProperties(node, {
      children: { get: () => [] },
      querySelectorAll: { value: () => [] },
    });
  }
  Object.assign(window, { Node: node.constructor });
  Object.assign(globalThis, { Node: node.constructor });
}

/** Mounts `node` in `at`, at `address`, for a member of `spaces`: what it draws, and what its reader does. */
export async function mountNode(
  at: HTMLElement,
  node: ReactNode,
  spaces: readonly unknown[],
  address = "/o/acme/s/spc_a/chat/chs_1",
) {
  admitDialogs(at);
  const root = createRoot(at);
  const queryClient = memberSpaceClient(spaces);
  queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  const router = createMemoryRouter([{ path: "*", element: node }], {
    initialEntries: [address],
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <RouterProvider router={router} />
        </I18nextProvider>
      </QueryClientProvider>,
    ),
  );
  const elements = () => elementsOf(at);
  const buttons = () => elements().filter(({ tagName }) => tagName === "BUTTON");
  const field = () => elements().find(({ tagName }) => tagName === "INPUT");
  return {
    queryClient,
    unmount: () => act(() => root.unmount()),
    elements,
    propsOf: <P,>(component: (props: P) => ReactNode) => givenTo(at, component),
    buttons,
    field,
    /** Where the router stands. */
    address: () => router.state.location.pathname,
    text: () => at.textContent ?? "",
    type: (value: string, at = field()!) =>
      act(async () => propsOf(at).onChange({ target: { value } })),
    /** Presses the first button whose name starts with `label`. */
    press: async (label: string) => {
      const button = buttons().find((candidate) => nameOf(candidate).startsWith(label))!;
      const nativeEvent = { preventDefault() {}, stopPropagation() {} };
      await act(async () =>
        propsOf(button).onClick({ ...nativeEvent, nativeEvent, currentTarget: button }),
      );
    },
  };
}
