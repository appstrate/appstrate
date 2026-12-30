// SPDX-License-Identifier: Apache-2.0

/**
 * The form of the dialog a page holds open, drawn beside it for its reader to fill in: a portal draws
 * nothing on the plain document.
 */

import { act, type ReactNode } from "react";
import { createStore, useStore } from "zustand";
import { propsOf } from "../../../../packages/ui/test/plain-document.ts";
import { FormModal } from "../components/form-modal.tsx";
import { nameOf, type inAcme, type mountNode } from "./mount-node.tsx";

/** `mount`: what draws it, and takes it away after the test (`inAcme`). */
export async function dialogForm(
  page: Pick<Awaited<ReturnType<typeof mountNode>>, "propsOf"> & { settle: () => Promise<unknown> },
  mount: ReturnType<typeof inAcme>["mount"],
  spaces: readonly unknown[],
) {
  const dialog = () => page.propsOf(FormModal)[0];
  const body = createStore<{ drawn: ReactNode }>(() => ({ drawn: dialog()?.children }));
  const Drawing = () => useStore(body, ({ drawn }) => drawn);
  const form = await mount(<Drawing />, spaces);
  const follow = () => act(async () => body.setState({ drawn: dialog()?.children }));
  /** Lets the page, then its form, land. */
  const settle = async () => {
    await page.settle();
    await follow();
    await form.settle();
    await follow();
  };
  const field = (id: string) =>
    form.elements().find(({ attributes }) => attributes.get("id") === id);
  const change = (id: string, target: object) =>
    act(async () => propsOf(field(id)!).onChange({ target }));
  return {
    ...form,
    settle,
    isOpen: () => dialog() !== undefined,
    title: () => dialog()!.title,
    /** Whether its button launches. */
    launches: () => !dialog()!.submitDisabled,
    field,
    /** What takes away each file its fields hold. */
    files: () =>
      form
        .buttons()
        .filter(({ attributes }) => attributes.has("data-remove-file"))
        .map(nameOf),
    type: async (value: string, id: string) => {
      await change(id, { value });
      await settle();
    },
    press: async (label: string) => {
      await form.press(label);
      await settle();
    },
    /** The field holds them once the form settles. */
    pick: (id: string, ...files: File[]) => change(id, { files, value: "" }),
    submit: async () => {
      await act(async () => dialog()!.onSubmit({ preventDefault() {} } as never));
      await settle();
    },
  };
}
