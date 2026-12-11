// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";

/**
 * A short word after a space's name (« Ici », « Propriétaire », « Retiré à l'enregistrement »): what
 * the space is to the subject. When the line runs out it truncates, its whole text on hover
 * (`title`, the text itself by default).
 */
export function SpaceTag({
  children,
  primary = false,
  title,
}: {
  children: string;
  primary?: boolean;
  title?: string;
}) {
  return (
    <span
      title={title ?? children}
      className={cn(
        "min-w-0 truncate rounded px-1 text-[10px] leading-4 font-medium",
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
