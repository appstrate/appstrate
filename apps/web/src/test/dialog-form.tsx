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
import { FormModal } from "../components/form-modal.tsx";
import { attachWith } from "./attach-files.ts";
import { nameOf, type inAcme, type mountNode } from "./mount-node.tsx";

/**
 * `mount`: what draws it, and takes it away after the test (`inAcme`); `composer`: the document its
 * message is written on and its files are chosen on, when it may ask for them.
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
  const message = () =>
    form
      .elements()
      .find((node) => node.tagName === "TEXTAREA" && nameOf(node).startsWith("Message à "));
  /** The box holds them, in the field called `title`, once the form settles. */
  const attachTo = (title: string, ...files: File[]) =>
    attachWith(composer!)(form, title, ...files);
  return {
    ...form,
    settle,
    isOpen: () => dialog() !== undefined,
    title: () => dialog()!.title,
    /** Whether its button launches. */
    launches: () => !dialog()!.submitDisabled,
    /** Whether its launch is on its way: it stands as it is, and cannot be closed. */
    isPending: () => dialog()!.isPending,
    /** The field of its message. */
    message,
    write: async (text: string) => {
      await form.type(text, message());
      await settle();
    },
    attachTo,
    /** In the message itself. */
    attach: (...files: File[]) => attachTo("Joindre au message", ...files),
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
      await form.type(value, field(id));
      await settle();
    },
    /** As the focus goes out of one of its fields. */
    blur: async () => {
      await act(async () => dialog()!.formProps!.onBlur!({} as never));
      await settle();
    },
    press: async (label: string) => {
      await form.press(label);
      await settle();
    },
    /** By the control of the field itself, which holds them once the form settles. */
    pick: async (id: string, ...files: File[]) => {
      await fire(field(id)!, "onClick");
      await composer!.choose(...files);
    },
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
