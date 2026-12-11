// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";

/** A short word after a space's name (« Ici », « Propriétaire »): what the space is to the subject. */
export function SpaceTag({
  children,
  primary = false,
}: {
  children: ReactNode;
  primary?: boolean;
}) {
  return (
    <span
      className={cn(
        "shrink-0 rounded px-1 text-[10px] leading-4 font-medium",
        primary ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** « Ici »: marks the space the app is acting in, wherever spaces are listed side by side. */
export function HereBadge() {
  const { t } = useTranslation("settings");
  return <SpaceTag primary>{t("reach.here")}</SpaceTag>;
}
