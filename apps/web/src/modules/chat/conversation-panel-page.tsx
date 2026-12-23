// SPDX-License-Identifier: Apache-2.0

import { useId, type ReactNode } from "react";
import { ArrowLeftIcon, XIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ArtifactAction } from "@appstrate/ui/components/artifact";
import { Button } from "@appstrate/ui/components/button";
import { AgentDetailPaneHeader } from "../../components/agent-detail/agent-detail-split";

/** What a page of the panel needs to know of the stack: where its way back leads, and how to go. */
export interface PanelNav {
  back: { label: string; onClick: () => void };
  /** The phone's sheet alone. */
  onClose?: (() => void) | undefined;
}

/** The phone's sheet has no toggle beside it: the panel's band carries its close button. */
export function PanelCloseButton({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation("chat");
  return (
    <ArtifactAction
      icon={XIcon}
      label={t("context.collapse")}
      className="shrink-0"
      onClick={onClose}
    />
  );
}

/**
 * A page over a tab of the panel: the way back to what is under it and the page's own actions in the
 * band, then the page, which scrolls, edge to edge ({@link PanelPageTitle} first).
 */
export function PanelPage({
  nav,
  actions,
  children,
}: {
  nav: PanelNav;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  return (
    <>
      <AgentDetailPaneHeader className="gap-1">
        <Button
          variant="ghost"
          size="sm"
          data-panel-back=""
          className="text-muted-foreground hover:text-foreground desktop-pointer:h-8 h-11 min-w-0 px-2"
          aria-label={t("context.back", { to: nav.back.label })}
          onClick={nav.back.onClick}
        >
          <ArrowLeftIcon />
          <span className="truncate">{nav.back.label}</span>
        </Button>
        <div className="ml-auto flex shrink-0 items-center">
          {actions}
          {nav.onClose ? <PanelCloseButton onClose={nav.onClose} /> : null}
        </div>
      </AgentDetailPaneHeader>
      <div className="min-h-0 flex-1 overflow-auto">{children}</div>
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
