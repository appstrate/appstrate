// SPDX-License-Identifier: Apache-2.0

/** What My assistant's lists share, its integrations and its schedules. */

import type { ReactNode } from "react";
import { Link } from "react-router";
import { Button } from "@appstrate/ui/components/button";

/** At the end of a list's title: the page that changes it. */
export function ListLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Button size="sm" variant="outline" className="ml-auto max-sm:h-10" render={<Link to={to} />}>
      {children}
    </Button>
  );
}

export function NoRow({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground px-4 py-6 text-center text-sm">{children}</p>;
}

/** `badge`: beside the name, below it where the name leaves no room. */
export function Row({
  icon,
  name,
  badge,
  detail,
  to,
  end,
}: {
  icon?: ReactNode;
  name: string;
  badge?: ReactNode;
  detail: string;
  to: string | undefined;
  end?: ReactNode;
}) {
  return (
    <li className="flex min-h-14 items-center gap-3 px-4 py-2 text-sm">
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
        <span className="text-muted-foreground truncate text-xs" title={detail}>
          {detail}
        </span>
      </div>
      {end}
    </li>
  );
}
