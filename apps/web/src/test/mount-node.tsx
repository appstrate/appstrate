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

/** Mounts `node` in `at`, at `address`, for a member of `spaces`: what it draws, and what its reader does. */
export async function mountNode(
  at: HTMLElement,
  node: ReactNode,
  spaces: readonly unknown[],
  address = "/o/acme/s/spc_a/chat/chs_1",
) {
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
