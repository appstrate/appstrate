// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { ArrowLeftIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { PanelBand } from "./panel-band";

/**
 * The width the panel's reading text stops at, from the left edge it shares with the tabs. All else
 * (rules, lines, tables, a file) runs edge to edge, however wide the panel is.
 */
export const PANEL_TEXT_CLASS = "max-w-4xl";

/** A page's way back: where it leads, and how to go. */
export interface PanelNav {
  label: string;
  onClick: () => void;
}

/**
 * A page over a tab of the panel: the way back to what is under it and the page's own actions in the
 * band, then the page, which scrolls, edge to edge ({@link PanelPageTitle} first). With no `nav` it
 * stands beside its list (`PanelColumns`), its actions at the end of its `title`.
 */
export function PanelPage({
  nav,
  actions,
  title,
  subject,
  children,
}: {
  nav: PanelNav | null;
  actions?: ReactNode;
  /** A {@link PanelPageTitle}, which stays in view beside a list. */
  title?: ReactNode;
  /** What the page is of, when it turns: another one starts afresh, at its top. */
  subject?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("common");
  if (!nav) {
    return (
      <>
        {title && (
          <div className="flex shrink-0 items-start pr-2">
            <div className="min-w-0 flex-1">{title}</div>
            <div className="flex shrink-0 items-center pt-3">{actions}</div>
          </div>
        )}
        <div key={subject} className="min-h-0 flex-1 overflow-auto">
          {children}
        </div>
      </>
    );
  }
  return (
    <>
      <PanelBand actions={actions}>
        <Button
          variant="ghost"
          size="sm"
          data-panel-back=""
          className="text-muted-foreground hover:text-foreground desktop-pointer:h-8 h-11 min-w-0 px-2"
          aria-label={t("sidePanel.back", { to: nav.label })}
          onClick={nav.onClick}
        >
          <ArrowLeftIcon />
          <span className="truncate">{nav.label}</span>
        </Button>
      </PanelBand>
      <div key={subject} className="min-h-0 flex-1 overflow-auto">
        {title}
        {children}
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
