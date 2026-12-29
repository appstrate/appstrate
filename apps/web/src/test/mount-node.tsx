// SPDX-License-Identifier: Apache-2.0

/**
 * A component mounted for real on the plain document (`installPlainDocument`), for what a static
 * render cannot reach: presses, typing, reads that answer. `mountNode` waits for no read: a suite
 * calls `settle`, or mounts through `inAcme`, which does.
 */

import { afterAll, afterEach, beforeAll, spyOn } from "bun:test";
import { act, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { elementsOf, propsOf, type Drawn } from "../../../../packages/ui/test/plain-document.ts";
import { client } from "../api/client.ts";
import i18n from "../i18n.ts";
import { orgSlugStore } from "../lib/request-scope.ts";
import { memberSpaceClient } from "./space-context.ts";

export const nameOf = (node: Drawn) => node.attributes.get("aria-label") ?? node.textContent ?? "";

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

/** What is drawn under `root`, read and worked as its reader does. */
export function within(root: () => HTMLElement) {
  const elements = () => elementsOf(root());
  const buttons = () => elements().filter(({ tagName }) => tagName === "BUTTON");
  const field = () => elements().find(({ tagName }) => tagName === "INPUT");
  const click = (tag: string, label: string) => {
    const target = elements().find(
      (each) => each.tagName === tag && nameOf(each).startsWith(label),
    )!;
    const nativeEvent = { preventDefault() {}, stopPropagation() {} };
    const event = { ...nativeEvent, nativeEvent, currentTarget: target, button: 0 };
    return propsOf(target).onClick(event);
  };
  const pressed = (tag: string, label: string) => act(async () => click(tag, label));
  return {
    elements,
    buttons,
    field,
    names: () => buttons().map(nameOf),
    text: () => root().textContent ?? "",
    type: (value: string, at = field()!) =>
      act(async () => propsOf(at).onChange({ target: { value } })),
    /** Presses the first button whose name starts with `label`. */
    press: (label: string) => pressed("BUTTON", label),
    /** Presses one after the other, each as soon as it is drawn: React draws what is hidden after them. */
    pressAtOnce: (...labels: string[]) =>
      act(async () => {
        for (const label of labels) flushSync(() => void click("BUTTON", label));
      }),
    /** Follows the first link whose name starts with `label`. */
    follow: (label: string) => pressed("A", label),
  };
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
  return {
    ...within(() => at),
    root: at,
    queryClient,
    unmount: () => act(() => root.unmount()),
    propsOf: <P,>(component: (props: P) => ReactNode) => givenTo(at, component),
    /** Lets the reads and writes land (bounded: one may never answer). */
    settle: async () => {
      for (let turn = 0, idle = 0; idle < 5 && turn < 100; turn += 1) {
        await act(() => Bun.sleep(1));
        idle = queryClient.isFetching() + queryClient.isMutating() ? 0 : idle + 1;
      }
    },
    /** Where the router stands. */
    address: () => router.state.location.pathname,
  };
}

/**
 * The filter row of the list `node` draws, once its reader presses « Filtres »: each filter's button,
 * its label then the values it names (`NiveauRacines`). `queryClient` holds the answers: a read it
 * lacks stays awaited.
 */
export async function openedFilters(
  at: HTMLElement,
  node: ReactNode,
  { queryClient, address }: { queryClient: QueryClient; address: string },
) {
  const slugs = orgSlugStore.getState();
  orgSlugStore.setState({ ids: { acme: "org_1" } });
  const get = spyOn(client, "GET").mockReturnValue(new Promise(() => {}));
  queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  const list = await mountNode(
    at,
    <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>,
    [],
    address,
  );
  try {
    const shut = new Set(list.buttons());
    await list.press("Filtres");
    return list
      .buttons()
      .filter((button) => !shut.has(button))
      .map(({ textContent }) => textContent ?? "");
  } finally {
    list.unmount();
    get.mockRestore();
    orgSlugStore.setState(slugs, true);
  }
}

/**
 * Called once per file, at its head: its reader is in the organization `acme` (`org_1`). `mount` is
 * `mountNode` in a root of `container`, settled as each of its presses is; after each test, what is
 * mounted leaves and the `spies` added are restored.
 */
export function inAcme(container: () => HTMLElement) {
  const slugs = orgSlugStore.getState();
  const mounted: (() => void)[] = [];
  const spies: { mockRestore: () => void }[] = [];
  const unmount = () => mounted.splice(0).forEach((leave) => leave());
  beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
  afterAll(() => orgSlugStore.setState(slugs, true));
  afterEach(() => {
    unmount();
    for (const spy of spies.splice(0)) spy.mockRestore();
  });
  const mount = async (node: ReactNode, spaces: readonly unknown[], address?: string) => {
    const drawn = await mountNode(container(), node, spaces, address);
    mounted.push(drawn.unmount);
    await drawn.settle();
    const press = async (label: string) => {
      await drawn.press(label);
      await drawn.settle();
    };
    return { ...drawn, press };
  };
  return { mount, unmount, spies };
}
