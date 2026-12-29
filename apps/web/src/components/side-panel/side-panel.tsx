// SPDX-License-Identifier: Apache-2.0

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Sheet, SheetContent, SheetTitle } from "@appstrate/ui/components/sheet";
import { useMediaQuery } from "../../hooks/use-media-query";
import { usePageCovered } from "../../hooks/use-page-covered";
import { PanelResizeHandle } from "../panel-resize";
import { ShellPanel } from "../shell-header-slots";
import { PanelFrameProvider, PanelWideProvider, sidePanelToggleId } from "./panel-frame";
import { PANEL_DOCKS, usePanelWidth, type PanelWidth } from "./panel-width";

interface SidePanelProps {
  /** The panel's DOM id, which its header button names too (`SidePanelToggle`). */
  id: string;
  /** Names the panel for screen readers. */
  label: string;
  open: boolean;
  onClose: () => void;
  /** Its closing movement is over, and its content gone. */
  onClosed?: () => void;
  enlarged: boolean;
  onEnlargedChange: (enlarged: boolean) => void;
  /** What the panel is about (a run and its status, a conversation), named once it is enlarged. */
  subject: ReactNode;
  width: PanelWidth;
  /** A `PanelContent`. */
  children: ReactNode;
}

/** The header button of a panel, while it is drawn. */
const toggleOf = (id: string) => document.getElementById(sidePanelToggleId(id));

/** No element has the focus: the one that had it is gone. */
const lost = (focused: Element | null) => !focused || focused === document.body;

/**
 * A page's side panel. Where the window has room for both ({@link PANEL_DOCKS}) it is docked at the
 * right, beside the page and the shell's header, resized from its left edge, and enlarged over the
 * whole page; else it is a sheet.
 * Either draws its content until it has slid out, and nothing after: what is closed reads nothing.
 */
export function SidePanel(props: SidePanelProps) {
  return useMediaQuery(PANEL_DOCKS) ? <DockedPanel {...props} /> : <PanelSheet {...props} />;
}

function DockedPanel({ onEnlargedChange, onClose, subject, ...props }: SidePanelProps) {
  const { open, enlarged } = props;
  const frame = {
    enlarged,
    subject,
    onEnlargedChange,
    onClose,
    reachPage: (act: () => void) => {
      if (enlarged) flushSync(() => onEnlargedChange(false));
      act();
    },
  };
  return (
    <PanelFrameProvider value={frame}>
      <ShellPanel covering={open && enlarged}>
        <DockedFrame {...props} />
      </ShellPanel>
    </PanelFrameProvider>
  );
}

/**
 * The panel over the room the page leaves it: enlarged, the panel alone grows, and the page under it
 * keeps its layout and its scroll. The width lives here, so that neither the page nor the content
 * renders again as the edge is dragged.
 */
function DockedFrame({
  id,
  label,
  open,
  enlarged,
  width,
  onClosed,
  children,
}: Omit<SidePanelProps, "onClose" | "onEnlargedChange" | "subject">) {
  const { t } = useTranslation("common");
  const panel = useRef<HTMLElement>(null);
  const size = usePanelWidth(width, panel, enlarged);
  const covered = usePageCovered();
  const wasOpen = useRef(open);
  const [drawn, setDrawn] = useState(open);
  if (open && !drawn) setDrawn(true);

  useEffect(() => {
    if (open || !drawn) return;
    let ignore = false;
    const movements = panel.current!.getAnimations().map(({ finished }) => finished);
    void Promise.allSettled(movements).then(() => {
      if (ignore) return;
      setDrawn(false);
      onClosed?.();
    });
    return () => {
      ignore = true;
    };
  }, [open, drawn, onClosed]);

  useEffect(() => {
    // Closed from its enlarged size, the page takes the focus once it is no longer `inert`.
    if (wasOpen.current === open || (covered && !open)) return;
    wasOpen.current = open;
    const focused = document.activeElement;
    if (open) {
      // The header button goes as the panel opens, and its focus with it.
      if (lost(focused)) panel.current?.focus();
    } else if (lost(focused) || panel.current?.contains(focused)) {
      toggleOf(id)?.focus();
    }
  }, [id, open, covered]);

  const motion = cn(
    "ease-surface",
    size.dragging ? "transition-none" : open ? "duration-base" : "duration-fast",
  );
  return (
    <>
      <div
        aria-hidden="true"
        className={cn("transition-[width]", motion)}
        style={{ width: open ? size.width : 0 }}
      />
      <aside
        ref={panel}
        id={id}
        aria-label={label}
        // Where the chat's composer leaves the focus as it mounts; the sheet has it too.
        data-side-panel=""
        tabIndex={-1}
        inert={!open}
        className={cn(
          "bg-card text-card-foreground absolute inset-y-0 right-0 flex flex-col outline-none",
          "transition-[width,translate]",
          motion,
          // Enlarged, its edge is the sidebar's.
          !enlarged && "border-l",
          !open && "translate-x-full",
        )}
        style={{ width: enlarged ? "100%" : size.width }}
      >
        <PanelWideProvider value={size.wide}>{drawn && children}</PanelWideProvider>
        {enlarged || size.width === undefined ? null : (
          // After the content, so the separator is not the panel's first tab stop.
          <PanelResizeHandle
            controls={id}
            label={t("sidePanel.resize")}
            width={size.width}
            min={size.min}
            max={size.max}
            clamp={size.clamp}
            onLive={size.setLive}
            onCommit={size.commit}
            onDraggingChange={size.setDragging}
            className="after:bg-muted-foreground/40 after:absolute after:top-1/2 after:left-0.5 after:h-8 after:w-0.5 after:-translate-y-1/2 after:rounded-full"
          />
        )}
      </aside>
    </>
  );
}

function PanelSheet({ id, label, open, onClose, onClosed, subject, children }: SidePanelProps) {
  /** What `reachPage` waits to do, while the sheet closes over the page. */
  const pending = useRef<(() => void) | null>(null);
  const opener = useRef<Element | null>(null);
  // Open as its page arrives, or as the page takes the place of its skeleton: it does not slide in.
  const [still, setStill] = useState(open);
  if (still && !open) setStill(false);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement;
  }, [open]);
  const frame = {
    enlarged: false,
    subject,
    onClose,
    reachPage: (act: () => void) => {
      pending.current = act;
      onClose();
    },
  };
  return (
    <PanelFrameProvider value={frame}>
      <Sheet
        open={open}
        // Base UI only ever closes it: it has no trigger.
        onOpenChange={onClose}
        onOpenChangeComplete={(nowOpen) => {
          if (nowOpen) return;
          onClosed?.();
          const act = pending.current;
          pending.current = null;
          act?.();
        }}
      >
        <SheetContent
          id={id}
          data-side-panel=""
          side="right"
          still={still}
          // The panel's band carries the one close control.
          showCloseButton={false}
          className="bg-card text-card-foreground flex w-[min(92vw,36rem)] flex-col gap-0 p-0 sm:max-w-none"
          // The way back of the page it opens on, the last of the stack; the default on a tab.
          initialFocus={() => {
            const ways = document
              .getElementById(id)
              ?.querySelectorAll<HTMLElement>("[data-panel-back]");
            return ways?.[ways.length - 1] ?? true;
          }}
          finalFocus={() => {
            if (pending.current) return false;
            // The header button is another element than the one that opened the sheet, gone since.
            const from = opener.current;
            return from instanceof HTMLElement && from.isConnected && !lost(from)
              ? from
              : (toggleOf(id) ?? true);
          }}
        >
          <SheetTitle className="sr-only">{label}</SheetTitle>
          {children}
        </SheetContent>
      </Sheet>
    </PanelFrameProvider>
  );
}
