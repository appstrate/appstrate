// SPDX-License-Identifier: Apache-2.0

/** `＋` in the box of a message, worked as its reader does. */

import { act, type ReactElement } from "react";
import type { installComposerDocument } from "../../../../packages/ui/test/composer-document.ts";
import { DropdownMenuContent } from "@appstrate/ui/components/dropdown-menu";
import type { mountNode } from "./mount-node.tsx";

export const PLUS = "Joindre des fichiers";

type Page = Pick<Awaited<ReturnType<typeof mountNode>>, "press" | "propsOf">;

/** The rows of its menu, which it has where files may go to several places. */
const rowsOf = (page: Page) => {
  const menu = page.propsOf(DropdownMenuContent).find(({ sheetTitle }) => sheetTitle === PLUS);
  const rows = (menu?.children ?? []) as ReactElement<{ children: string; onClick: () => void }>[];
  return rows.map(({ props }) => props);
};
export const placesOf = (page: Page) => rowsOf(page).map(({ children }) => children);

/** Attaches files to the place called `title`; `choose` answers the file picker. */
export const attachWith =
  ({ choose }: Pick<ReturnType<typeof installComposerDocument>, "choose">) =>
  async (page: Page, title: string, ...files: File[]) => {
    await page.press(PLUS);
    await act(async () =>
      rowsOf(page)
        .find(({ children }) => children === title)
        ?.onClick(),
    );
    await choose(...files);
  };
