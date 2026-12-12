// SPDX-License-Identifier: Apache-2.0

/**
 * A page's title block in the shell header's lead row, the place every level gives it: its one
 * `<h1>`, a line under it, and whatever stands beside the title (status pills). A detail page with
 * an identity tile and tabs draws `DetailBar`, which shares this title's type; a page with a
 * heading only (a settings entry, an onboarding step, a sign-in form) draws this.
 */
import type { ReactNode } from "react";
import { ShellHeaderLead } from "./shell-header-slots";
import { SkeletonLine } from "./skeleton-line";

/** The title's type, shared with `DetailBar` so every level titles its pages alike. */
export const SHELL_TITLE_CLASS = "truncate text-base leading-6 font-semibold md:text-[17px]";

export function ShellPageHeading({
  title,
  description,
  aside,
}: {
  /** `undefined` while the page still reads what it is: a skeleton holds the title's place. */
  title: ReactNode | undefined;
  description?: ReactNode;
  /** Beside the title, on its line: status pills. */
  aside?: ReactNode;
}) {
  return (
    <ShellHeaderLead>
      <div className="flex min-w-0 flex-col">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {title === undefined ? (
            <SkeletonLine className={`w-48 ${SHELL_TITLE_CLASS}`} />
          ) : (
            <h1 className={SHELL_TITLE_CLASS}>{title}</h1>
          )}
          {aside}
        </div>
        {description && <p className="text-muted-foreground text-sm">{description}</p>}
      </div>
    </ShellHeaderLead>
  );
}
