// SPDX-License-Identifier: Apache-2.0

import { useId, type ReactNode } from "react";
import { ArrowLeftIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { PanelBand } from "./panel-band";

/** The column the panel's text and lines keep once it is enlarged; a narrower panel is all column. */
export const PANEL_COLUMN = "mx-auto w-full max-w-4xl";

/** What a page of the panel needs to know of the stack: where its way back leads, and how to go. */
export interface PanelNav {
  back: { label: string; onClick: () => void };
}

/**
 * A page over a tab of the panel: the way back to what is under it and the page's own actions in the
 * band, then the page, which scrolls, edge to edge ({@link PanelPageTitle} first). `wide`: it takes
 * the enlarged panel's whole width, and its height (a file).
 */
export function PanelPage({
  nav,
  actions,
  wide = false,
  children,
}: {
  nav: PanelNav;
  actions?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation("common");
  return (
    <>
      <PanelBand actions={actions}>
        <Button
          variant="ghost"
          size="sm"
          data-panel-back=""
          className="text-muted-foreground hover:text-foreground desktop-pointer:h-8 h-11 min-w-0 px-2"
          aria-label={t("sidePanel.back", { to: nav.back.label })}
          onClick={nav.back.onClick}
        >
          <ArrowLeftIcon />
          <span className="truncate">{nav.back.label}</span>
        </Button>
      </PanelBand>
      <div className="min-h-0 flex-1 overflow-auto">
        {wide ? children : <div className={PANEL_COLUMN}>{children}</div>}
      </div>
    </>
  );
}

/** What a page is about, over the facts that place it (`children`). */
export function PanelPageTitle({
  lead,
  title,
  children,
}: {
  lead?: ReactNode;
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3 px-4 pt-4">
      {lead}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h2 className="text-base leading-6 font-semibold break-words">{title}</h2>
        {children ? <div className="text-muted-foreground text-xs">{children}</div> : null}
      </div>
    </div>
  );
}

/** A section of a page. Its lines run edge to edge: text alone brings its own `px-4`. */
export function PanelPageSection({
  title,
  count,
  children,
}: {
  title: string;
  count?: number | undefined;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1">
      <h3 id={headingId} className="text-muted-foreground px-4 text-xs font-medium">
        {title}
        {count === undefined ? null : (
          <span className="ml-1.5 font-normal tabular-nums">{count}</span>
        )}
      </h3>
      {children}
    </section>
  );
}
