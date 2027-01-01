// SPDX-License-Identifier: Apache-2.0

/** The keyboard submit of a dialog's form, whichever of its fields has the focus. */

import { expect, it } from "bun:test";
import { propsOf, installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { inAcme } from "../../test/mount-node.tsx";
import { FormBody } from "../form-modal.tsx";

const { mount } = inAcme(installPlainDocument());

/** Whether the form asks to be submitted, and keeps the key to itself, on `pressed`. */
async function submits(
  pressed: object,
  props: { isPending?: boolean; submitDisabled?: boolean } = {},
) {
  const drawn = await mount(
    <FormBody onCancel={() => {}} onSubmit={() => {}} {...props}>
      <textarea />
    </FormBody>,
    [],
  );
  const find = (name: string) => drawn.elements().find(({ tagName }) => tagName === name)!;
  const form = find("FORM");
  let asked = false;
  let kept = false;
  form.requestSubmit = () => void (asked = true);
  (propsOf(form) as unknown as { onKeyDown: (event: object) => void }).onKeyDown({
    key: "Enter",
    nativeEvent: {},
    currentTarget: form,
    target: find("TEXTAREA"),
    preventDefault: () => void (kept = true),
    ...pressed,
  });
  return { asked, kept };
}

it.each([["metaKey"], ["ctrlKey"]])("submits on Enter with %s", async (held) => {
  expect(await submits({ [held]: true })).toEqual({ asked: true, kept: true });
});

it.each([
  ["Enter alone", {}],
  ["another key", { key: "a", metaKey: true }],
  ["an IME composing", { metaKey: true, nativeEvent: { isComposing: true } }],
  ["the key that ends a composition", { metaKey: true, nativeEvent: { keyCode: 229 } }],
  ["a key a field took", { metaKey: true, defaultPrevented: true }],
  ["a dialog opened from the form", { metaKey: true, target: null }],
])("leaves %s alone", async (_, pressed) => {
  expect(await submits(pressed)).toEqual({ asked: false, kept: false });
});

// Kept all the same: on a button, a file field's among them, the browser would press it.
it.each([["isPending"], ["submitDisabled"]])(
  "submits nothing its button would not: %s",
  async (off) => {
    expect(await submits({ metaKey: true }, { [off]: true })).toEqual({ asked: false, kept: true });
  },
);
