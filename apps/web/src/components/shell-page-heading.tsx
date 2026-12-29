// SPDX-License-Identifier: Apache-2.0

/**
 * A page's heading in the shell header's lead row: its one `<h1>` and a line under it, for a page
 * with a heading only (an onboarding step, a sign-in form). A detail page draws `DetailBar`, whose
 * title closes the trail.
 */
import type { ReactNode } from "react";
import { ShellHeaderLead } from "./shell-header-slots";
import { SkeletonLine } from "./skeleton-line";

const TITLE_CLASS = "truncate text-base leading-6 font-semibold md:text-[17px]";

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
          <SkeletonLine className={`w-48 ${TITLE_CLASS}`} />
        ) : (
          <h1 className={TITLE_CLASS}>{title}</h1>
        )}
        {description && <p className="text-muted-foreground text-sm">{description}</p>}
      </div>
    </ShellHeaderLead>
  );
}
