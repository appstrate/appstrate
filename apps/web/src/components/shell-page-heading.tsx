// SPDX-License-Identifier: Apache-2.0

/**
 * A page's title block in the shell header's lead row: its one `<h1>` and a line under it. A detail
 * page with an identity tile and tabs draws `DetailBar`, which shares this title's type; a page with
 * a heading only (an onboarding step, a sign-in form) draws this.
 */
import type { ReactNode } from "react";
import { ShellHeaderLead } from "./shell-header-slots";
import { SkeletonLine } from "./skeleton-line";

/** The title's type, shared with `DetailBar` so the header titles every page alike. */
export const SHELL_TITLE_CLASS = "truncate text-base leading-6 font-semibold md:text-[17px]";

export function ShellPageHeading({
  title,
  description,
}: {
  /** `undefined` while the page still reads what it is: a skeleton holds the title's place. */
  title: ReactNode;
  description?: ReactNode;
}) {
  return (
    <ShellHeaderLead>
      <div className="flex min-w-0 flex-col">
        {title === undefined ? (
          <SkeletonLine className={`w-48 ${SHELL_TITLE_CLASS}`} />
        ) : (
          <h1 className={SHELL_TITLE_CLASS}>{title}</h1>
        )}
        {description && <p className="text-muted-foreground text-sm">{description}</p>}
      </div>
    </ShellHeaderLead>
  );
}
