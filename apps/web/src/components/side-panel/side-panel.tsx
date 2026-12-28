// SPDX-License-Identifier: Apache-2.0

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Sheet, SheetContent, SheetTitle } from "@appstrate/ui/components/sheet";
import { LG_AND_UP, useMediaQuery } from "../../hooks/use-media-query";
import { usePageCovered } from "../../hooks/use-page-covered";
import { PanelResizeHandle } from "../panel-resize";
import { ShellPanel } from "../shell-header-slots";
import { PanelFrameProvider, sidePanelToggleId } from "./panel-frame";
import { usePanelWidth, type PanelWidth } from "./panel-width";

interface SidePanelProps {
  /** The panel's DOM id, which its header button names too (`SidePanelToggle`). */
  id: string;
  /** Names the panel for screen readers. */
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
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
 * A page's side panel. From `lg` up it is docked at the right of the window, beside the page and the
 * shell's header, resized from its left edge, and enlarged over the whole page; below, it is a sheet.
 */
export function SidePanel(props: SidePanelProps) {
  return useMediaQuery(LG_AND_UP) ? <DockedPanel {...props} /> : <PanelSheet {...props} />;
}

function DockedPanel({ onEnlargedChange, onOpenChange, subject, ...props }: SidePanelProps) {
  const { open, enlarged } = props;
  const frame = useMemo(
    () => ({
      open,
      enlarged,
      subject,
      onEnlargedChange,
      onClose: () => onOpenChange(false),
      reachPage: (act: () => void) => {
        if (enlarged) flushSync(() => onEnlargedChange(false));
        act();
      },
    }),
    [open, enlarged, subject, onEnlargedChange, onOpenChange],
  );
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
 * keeps its layout and its scroll. It stays mounted while closed, for its movement. The width lives
 * here, so that neither the page nor the content renders again as the edge is dragged.
 */
function DockedFrame({
  id,
  label,
  open,
  enlarged,
  width,
  children,
}: Omit<SidePanelProps, "onOpenChange" | "onEnlargedChange" | "subject">) {
  const { t } = useTranslation("common");
  const panel = useRef<HTMLElement>(null);
  const size = usePanelWidth(width, panel);
  const covered = usePageCovered();
  const wasOpen = useRef(open);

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
        // Where the chat's composer leaves the focus as it mounts.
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
        {children}
        {enlarged ? null : (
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

function PanelSheet({ id, label, open, onOpenChange, subject, children }: SidePanelProps) {
  /** What `reachPage` waits to do, while the sheet closes over the page. */
  const pending = useRef<(() => void) | null>(null);
  const opener = useRef<Element | null>(null);
  // Open as its page arrives, or as the page takes the place of its skeleton: it does not slide in.
  const [still, setStill] = useState(open);
  if (still && !open) setStill(false);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement;
  }, [open]);
  const frame = useMemo(
    () => ({
      open,
      enlarged: false,
      subject,
      onClose: () => onOpenChange(false),
      reachPage: (act: () => void) => {
        pending.current = act;
        onOpenChange(false);
      },
    }),
    [open, subject, onOpenChange],
  );
  return (
    <PanelFrameProvider value={frame}>
      <Sheet
        open={open}
        onOpenChange={onOpenChange}
        onOpenChangeComplete={(nowOpen) => {
          const act = pending.current;
          if (nowOpen || !act) return;
          pending.current = null;
          act();
        }}
      >
        <SheetContent
          id={id}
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
