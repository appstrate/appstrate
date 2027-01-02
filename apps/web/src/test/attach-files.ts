// SPDX-License-Identifier: Apache-2.0

/** `＋` in the box of a message, worked as its reader does. */

import { act, type ReactElement, type ReactNode } from "react";
import type { installComposerDocument } from "../../../../packages/ui/test/composer-document.ts";
import { linesOf } from "../../../../packages/ui/test/plain-document.ts";
import { DropdownMenuContent } from "@appstrate/ui/components/dropdown-menu";
import type { mountNode } from "./mount-node.tsx";

export const PLUS = "Joindre des fichiers";

type Page = Pick<Awaited<ReturnType<typeof mountNode>>, "press" | "propsOf">;

/** The rows of its menu, which it has where files may go to several places. */
const rowsOf = (page: Page) => {
  const menu = page.propsOf(DropdownMenuContent).find(({ sheetTitle }) => sheetTitle === PLUS);
  const rows = (menu?.children ?? []) as ReactElement<{
    children: ReactNode;
    onClick: () => void;
  }>[];
  return rows.map(({ props: { children, onClick } }) => {
    const [title, told] = linesOf(children);
    return { title, told, onClick };
  });
};
export const placesOf = (page: Page) => rowsOf(page).map(({ title }) => title);
/** What is said under the name of the place called `title`. */
export const toldOf = (page: Page, title: string) =>
  rowsOf(page).find((row) => row.title === title)?.told;

/** Attaches files to the place called `title`; `choose` answers the file picker. */
export const attachWith =
  ({ choose }: Pick<ReturnType<typeof installComposerDocument>, "choose">) =>
  async (page: Page, title: string, ...files: File[]) => {
    await page.press(PLUS);
    await act(async () =>
      rowsOf(page)
        .find((row) => row.title === title)
        ?.onClick(),
    );
    await choose(...files);
  };
