// SPDX-License-Identifier: Apache-2.0

/** The rows of My assistant's lists, its integrations and its schedules. */

import type { ReactNode } from "react";
import { Link } from "react-router";

export function NoRow({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground px-4 py-6 text-center text-sm">{children}</p>;
}

/**
 * `badge`: beside the name, below it where the name leaves no room. `detailTitle`: what the detail
 * sums up, itself when omitted. `below`: at the row's end where there is room, on a line of its own
 * on a phone.
 */
export function Row({
  icon,
  name,
  badge,
  detail,
  detailTitle,
  to,
  end,
  below,
}: {
  icon?: ReactNode;
  name: string;
  badge?: ReactNode;
  detail: ReactNode;
  detailTitle?: string;
  to: string | undefined;
  end?: ReactNode;
  below?: ReactNode;
}) {
  return (
    <li className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 text-sm">
      {icon}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5">
          {to ? (
            <Link
              to={to}
              title={name}
              className="focus-visible:ring-ring max-w-full truncate rounded-sm font-medium outline-none hover:underline focus-visible:ring-2"
            >
              {name}
            </Link>
          ) : (
            <span className="max-w-full truncate font-medium" title={name}>
              {name}
            </span>
          )}
          {badge}
        </div>
        <span
          className="text-muted-foreground truncate text-xs"
          title={detailTitle ?? (typeof detail === "string" ? detail : undefined)}
        >
          {detail}
        </span>
      </div>
      {end}
      {below && <div className="max-w-full max-sm:w-full sm:max-w-1/2">{below}</div>}
    </li>
  );
}
