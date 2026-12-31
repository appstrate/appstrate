// SPDX-License-Identifier: Apache-2.0

/**
 * The shape of a message's box, and the box while what it needs is read. It folds by its own width,
 * the `composer` container, and so does what stands in its slots (`@md/composer:`). Narrow, it is one
 * line: `＋`, the text, the action. Wider, the text has a line of its own over the others. On a screen
 * too short for two (`md-short`), the action joins the text.
 */

import type { ReactNode } from "react";
import { cn } from "../cn.ts";
import { Skeleton } from "../components/skeleton.tsx";
import { COMPOSER_FRAME_CLASS } from "../transcript/turn.tsx";

export const COMPOSER_BOX_CLASS = `${COMPOSER_FRAME_CLASS} @container/composer relative gap-1`;

export const COMPOSER_RECIPIENT_CLASS = "-ml-2 flex flex-col empty:hidden";

export const COMPOSER_ROW_CLASS =
  "flex flex-wrap items-end gap-x-2 gap-y-1 @md/composer:items-center";

export const COMPOSER_FIELD_CLASS =
  "relative order-3 min-w-0 flex-1 @md/composer:order-1 @md/composer:basis-full @md/composer:md-short:basis-0";

/** The height of its text, as it is typed and as it waits. */
export const COMPOSER_TEXT_CLASS =
  "min-h-11 py-2.5 text-base desktop-pointer:min-h-8 desktop-pointer:py-1.5 desktop-pointer:text-sm @md/composer:py-1 @md/composer:desktop-pointer:min-h-9 @md/composer:desktop-pointer:py-1";

/**
 * Padded for the focus rings of its fields, which it would cut. Its basis adds its margins back:
 * `basis-full` would leave the row's gap free, where a part whose basis is 0 fits.
 */
export const COMPOSER_PARAMETERS_CLASS =
  "order-1 -mx-1 max-h-60 basis-[calc(100%+0.5rem)] overflow-y-auto p-1 empty:hidden @md/composer:order-2 @md/composer:md-short:order-3";

export const COMPOSER_TOOLS_CLASS =
  "order-2 flex min-w-0 items-center gap-1.5 empty:hidden @md/composer:order-3 @md/composer:flex-1 @md/composer:md-short:order-4 @md/composer:md-short:basis-full";

export const COMPOSER_ACTIONS_CLASS =
  "order-4 ml-auto flex shrink-0 items-center gap-2 empty:hidden @md/composer:order-5 @md/composer:md-short:order-2";

/** One of its buttons. */
export function ComposerButtonSkeleton() {
  return <Skeleton className="desktop-pointer:size-8 size-11 shrink-0 rounded-lg" />;
}

export function ComposerSkeleton({
  recipient,
  placeholder,
  attaches = true,
  tools,
}: {
  recipient?: ReactNode;
  placeholder: ReactNode;
  /** It takes files for sure: `＋` is there. */
  attaches?: boolean;
  /** Beside `＋`. */
  tools?: ReactNode;
}) {
  return (
    <div aria-hidden className={COMPOSER_BOX_CLASS}>
      <div className={COMPOSER_RECIPIENT_CLASS}>{recipient}</div>
      <div className={COMPOSER_ROW_CLASS}>
        <div className={COMPOSER_FIELD_CLASS}>
          <div className={cn(COMPOSER_TEXT_CLASS, "text-muted-foreground truncate")}>
            {placeholder}
          </div>
        </div>
        <div className={COMPOSER_TOOLS_CLASS}>
          {attaches && <ComposerButtonSkeleton />}
          {tools}
        </div>
        <div className={COMPOSER_ACTIONS_CLASS}>
          <ComposerButtonSkeleton />
        </div>
      </div>
    </div>
  );
}
