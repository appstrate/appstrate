// SPDX-License-Identifier: Apache-2.0

/**
 * The form of the dialog a page holds open, drawn beside it for its reader to fill in: a portal draws
 * nothing on the plain document.
 */

import { act, type ReactNode } from "react";
import { createStore, useStore } from "zustand";
import {
  fire,
  type installComposerDocument,
} from "../../../../packages/ui/test/composer-document.ts";
import { propsOf } from "../../../../packages/ui/test/plain-document.ts";
import { FormModal } from "../components/form-modal.tsx";
import { attachWith, PLUS } from "./attach-files.ts";
import { nameOf, type inAcme, type mountNode } from "./mount-node.tsx";

/**
 * `mount`: what draws it, and takes it away after the test (`inAcme`); `composer`: the document its
 * message is written on, when it may ask for one.
 */
export async function dialogForm(
  page: Pick<Awaited<ReturnType<typeof mountNode>>, "propsOf"> & { settle: () => Promise<unknown> },
  mount: ReturnType<typeof inAcme>["mount"],
  spaces: readonly unknown[],
  composer?: ReturnType<typeof installComposerDocument>,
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
  const message = () =>
    form
      .elements()
      .find((node) => node.tagName === "TEXTAREA" && nameOf(node).startsWith("Message à "));
  return {
    ...form,
    settle,
    isOpen: () => dialog() !== undefined,
    title: () => dialog()!.title,
    /** Whether its button launches. */
    launches: () => !dialog()!.submitDisabled,
    /** Whether it was pressed, and leaves by itself. */
    waits: () => dialog()!.isWaiting,
    /** Whether its launch is on its way: it stands as it is, and cannot be closed. */
    isPending: () => dialog()!.isPending,
    /** The field of its message. */
    message,
    write: async (text: string) => {
      await form.type(text, message());
      await settle();
    },
    /** The files are in the message once the form settles. */
    attach: (...files: File[]) => attachWith(composer!)(form, PLUS, ...files),
    /** Enter in its message, a modifier held or not. */
    enter: async (modifiers: object = {}) => {
      await fire(message()!, "onKeyDown", { key: "Enter", ...modifiers });
      await settle();
    },
    field,
    /** What takes away each file its message, then its fields hold. */
    files: () =>
      form
        .buttons()
        .map(nameOf)
        .filter((name) => name.startsWith("Retirer ")),
    type: async (value: string, id: string) => {
      await change(id, { value });
      await settle();
    },
    press: async (label: string) => {
      await form.press(label);
      await settle();
    },
    /** The field holds them once the form settles. */
    pick: (id: string, ...files: File[]) => change(`${id}-file`, { files, value: "" }),
    close: async () => {
      await act(async () => dialog()!.onClose());
      await settle();
    },
    submit: async () => {
      await act(async () => dialog()!.onSubmit({ preventDefault() {} } as never));
      await settle();
    },
  };
}
