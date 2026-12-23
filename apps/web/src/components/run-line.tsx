// SPDX-License-Identifier: Apache-2.0

import type { LucideIcon } from "lucide-react";
import { Link } from "react-router";
import { cn } from "@appstrate/ui/cn";

/**
 * What ties a run to another one, in words after an icon: a link to that run with an `href`, the
 * words alone without.
 */
export function RunLine({
  href,
  runNumber,
  icon: Icon,
  label,
  subject,
  compact = false,
  className,
}: {
  href: string | undefined;
  /** The linked run's, for its page to show before it loads. */
  runNumber?: number | null;
  icon: LucideIcon;
  label: string;
  /** Whose words these are, said before them in the link's name: a list repeats them row after row. */
  subject?: string;
  /** The icon alone in a container under 32rem. */
  compact?: boolean;
  className?: string;
}) {
  const box = cn(
    "text-muted-foreground inline-flex max-w-full min-w-0 items-center gap-1 text-xs",
    className,
  );
  const words = (
    <>
      <Icon size={12} className="shrink-0" aria-hidden />
      <span className={cn("truncate", compact && "@max-lg:sr-only")}>{label}</span>
    </>
  );
  if (!href) return <span className={box}>{words}</span>;
  return (
    <Link
      to={href}
      state={{ runNumber }}
      title={label}
      className={cn(box, "hover:text-foreground")}
    >
      {subject && <span className="sr-only">{`${subject} `}</span>}
      {words}
    </Link>
  );
}
