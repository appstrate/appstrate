// SPDX-License-Identifier: Apache-2.0

/**
 * A dropdown menu from `md` up; below, the same items as rows of a panel from the bottom
 * (`SheetMenuContent`): 48 px tall, the same open state, the same `onClick` (the menu closes after
 * it unless the item says `closeOnClick={false}`). A sub-menu is a level there: its trigger is a
 * row with a chevron, and its rows replace the menu's under its words, with a way back. The width
 * picks the container here, once, so no call site does.
 */

import * as React from "react";
import { createPortal } from "react-dom";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { useRender } from "@base-ui/react/use-render";
import { Check, ChevronRight } from "lucide-react";

import { cn } from "../cn.ts";
import { splitAnchoring, type WithClassName } from "./primitive-props.ts";
import { useIsMobile } from "../use-mobile.ts";
import { Sheet, SheetTrigger } from "./sheet.tsx";
import {
  MENU_TITLE_CLASS,
  MenuHeading,
  SHEET_LABEL_CLASS,
  SHEET_ROW_CLASS,
  SheetMenuContent,
  SheetMenuLevelRow,
} from "./sheet-menu.tsx";
import { useUiLabels } from "./ui-labels.ts";
import { triggerName, withoutAnchoring } from "./sheet-menu-props.ts";

/** A sub-menu open as the sheet's level: which one, and its trigger's words. */
interface SheetLevel {
  id: string;
  title: string;
}

/**
 * Below `md`: the menu is a sheet, named after its trigger, closed by a selected row. `level` is
 * the sub-menu open in the menu's place, its rows drawn into `slot`.
 */
interface MenuSheet {
  name: string;
  setName: (name: string) => void;
  close: () => void;
  level: SheetLevel | null;
  setLevel: (level: SheetLevel | null) => void;
  slot: HTMLElement | null;
  setSlot: (slot: HTMLElement | null) => void;
}

const MenuSheetContext = React.createContext<MenuSheet | null>(null);

/** On a sheet, the id of the sub-menu: the level its trigger opens. */
const SubSheetContext = React.createContext<string | undefined>(undefined);

/**
 * From `md` up, closes the menu a sub-menu trigger sits in and every one above it, as an item's
 * press does.
 */
const MenuCloseContext = React.createContext<() => void>(() => {});

interface DropdownMenuProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  modal?: boolean;
  children?: React.ReactNode;
}

function DropdownMenu({ open, defaultOpen, onOpenChange, modal, children }: DropdownMenuProps) {
  const mobile = useIsMobile();
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen ?? false);
  const [name, setName] = React.useState("");
  const [level, setLevel] = React.useState<SheetLevel | null>(null);
  const [slot, setSlot] = React.useState<HTMLElement | null>(null);
  const actions = React.useRef<MenuPrimitive.Root.Actions>(null);
  const close = React.useCallback(() => actions.current?.close(), []);
  if (!mobile) {
    return (
      <MenuPrimitive.Root
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={onOpenChange}
        modal={modal}
        actionsRef={actions}
      >
        <MenuCloseContext.Provider value={close}>{children}</MenuCloseContext.Provider>
      </MenuPrimitive.Root>
    );
  }
  const setOpen = (next: boolean) => {
    // A closed menu opens again on its rows.
    if (!next) setLevel(null);
    if (open === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  return (
    <MenuSheetContext.Provider
      value={{ name, setName, close: () => setOpen(false), level, setLevel, slot, setSlot }}
    >
      <Sheet
        open={open ?? uncontrolledOpen}
        // Escape goes up from a level, as the way back does; from the rows it closes.
        onOpenChange={(next, details) =>
          !next && level && details.reason === "escape-key" ? setLevel(null) : setOpen(next)
        }
      >
        {children}
      </Sheet>
    </MenuSheetContext.Provider>
  );
}

function DropdownMenuTrigger({ onClick, ...props }: MenuPrimitive.Trigger.Props) {
  const sheet = React.useContext(MenuSheetContext);
  if (!sheet) return <MenuPrimitive.Trigger onClick={onClick} {...props} />;
  return (
    <SheetTrigger
      onClick={(event) => {
        onClick?.(event);
        sheet.setName(triggerName(event.currentTarget));
      }}
      {...(props as React.ComponentProps<typeof SheetTrigger>)}
    />
  );
}

function DropdownMenuSub(props: Omit<MenuPrimitive.SubmenuRoot.Props, "actionsRef">) {
  const sheet = React.useContext(MenuSheetContext);
  const id = React.useId();
  const closeAbove = React.useContext(MenuCloseContext);
  const actions = React.useRef<MenuPrimitive.Root.Actions>(null);
  const close = React.useCallback(() => {
    actions.current?.close();
    closeAbove();
  }, [closeAbove]);
  if (!sheet)
    return (
      <MenuCloseContext.Provider value={close}>
        <MenuPrimitive.SubmenuRoot {...props} actionsRef={actions} />
      </MenuCloseContext.Provider>
    );
  return <SubSheetContext.Provider value={id}>{props.children}</SubSheetContext.Provider>;
}

/** A highlighted menu item, or a sheet row with the keyboard focus. */
const DESTRUCTIVE_ITEM =
  "text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive focus-visible:bg-destructive/10";

function DropdownMenuSubTrigger({
  className,
  variant,
  inset,
  closeOnClick = false,
  onClick,
  children,
  ...props
}: WithClassName<MenuPrimitive.SubmenuTrigger.Props> & {
  inset?: boolean;
  variant?: "default" | "destructive";
  /**
   * From `md` up, a press of the trigger itself (a click, Enter, Space) is an item's: its `onClick`
   * runs, a link `render` is followed, and the menu closes. A hover or ArrowRight still opens the
   * sub-menu; so does a touch, as the sheet's row does below `md`, the only way to its rows there.
   */
  closeOnClick?: boolean;
}) {
  const sheet = React.useContext(MenuSheetContext);
  const id = React.useContext(SubSheetContext);
  const close = React.useContext(MenuCloseContext);
  if (sheet && id) {
    const marks = Object.fromEntries(
      Object.entries(props).filter(([key]) => key.startsWith("data-")),
    );
    return (
      <SheetMenuLevelRow
        {...marks}
        data-sheet-level={id}
        disabled={props.disabled}
        className={cn(variant === "destructive" && DESTRUCTIVE_ITEM, className)}
        onClick={(event) => sheet.setLevel({ id, title: triggerName(event.currentTarget) })}
      >
        {children}
      </SheetMenuLevelRow>
    );
  }
  return (
    <MenuPrimitive.SubmenuTrigger
      className={cn(
        "data-highlighted:bg-accent data-popup-open:bg-accent flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
        inset && "pl-8",
        variant === "destructive" && DESTRUCTIVE_ITEM,
        className,
      )}
      {...props}
      onClick={
        closeOnClick
          ? (event) => {
              // A touch opened the sub-menu on its press: the link is not followed.
              if ((event.nativeEvent as Partial<PointerEvent>).pointerType === "touch") {
                event.preventDefault();
                return;
              }
              onClick?.(event);
              // Base UI's own handler would open the sub-menu, as Enter and Space do by default.
              event.preventBaseUIHandler();
              close();
            }
          : onClick
      }
    >
      {children}
      <ChevronRight className="ml-auto" />
    </MenuPrimitive.SubmenuTrigger>
  );
}

const POPUP_CLASS =
  "bg-popover text-popover-foreground data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 min-w-[8rem] origin-(--transform-origin) rounded-md border p-1 outline-none";

type MenuContentProps = WithClassName<MenuPrimitive.Popup.Props> &
  Omit<MenuPrimitive.Positioner.Props, "className" | "render" | "style" | "children">;

function DropdownMenuSubContent({ className, ...props }: MenuContentProps) {
  const sheet = React.useContext(MenuSheetContext);
  const id = React.useContext(SubSheetContext);
  if (sheet) {
    // Drawn only as the open level, in its place in the sheet.
    if (sheet.level?.id !== id || !sheet.slot) return null;
    return createPortal(
      <div className={cn("flex flex-col", className)}>{props.children as React.ReactNode}</div>,
      sheet.slot,
    );
  }
  const [positioning, popup] = splitAnchoring(props);
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner className="z-50" {...positioning}>
        <MenuPrimitive.Popup
          className={cn(POPUP_CLASS, "overflow-hidden shadow-lg", className)}
          {...popup}
        />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

function DropdownMenuContent({
  className,
  sideOffset = 4,
  title,
  sheetTitle,
  children,
  ...props
}: MenuContentProps & {
  /**
   * The menu's name, said on every format: the sheet's heading below `md` (as a level's is), a
   * label atop the items from `md` up (« Activer dans… » over the spaces).
   */
  title?: string;
  /**
   * The menu's name below `md` only, where nothing beside the sheet says what it is about (the
   * dropdown, next to its trigger, needs none). Without either the sheet is named after its
   * trigger, for a screen reader only.
   */
  sheetTitle?: string;
}) {
  const sheet = React.useContext(MenuSheetContext);
  if (sheet) {
    const heading = title ?? sheetTitle;
    return (
      <SheetMenuContent
        title={heading ?? sheet.name}
        showTitle={heading !== undefined && !sheet.level}
        className={className}
        {...(withoutAnchoring(props) as Omit<
          React.ComponentProps<typeof SheetMenuContent>,
          "title" | "children"
        >)}
      >
        <SheetLevelHeading sheet={sheet} />
        {/* The rows stay mounted under a level: its own rows are drawn from them, into the slot. */}
        <div className="flex flex-col py-2" hidden={sheet.level !== null}>
          {children as React.ReactNode}
        </div>
        <SheetLevelSlot open={sheet.level !== null} />
      </SheetMenuContent>
    );
  }
  const [positioning, popup] = splitAnchoring(props);
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner className="z-50" sideOffset={sideOffset} {...positioning}>
        <MenuPrimitive.Popup
          className={cn(
            POPUP_CLASS,
            "max-h-(--available-height) overflow-x-hidden overflow-y-auto shadow-md",
            className,
          )}
          {...popup}
        >
          {title !== undefined && (
            <DropdownMenuLabel className="text-muted-foreground text-xs font-medium">
              {title}
            </DropdownMenuLabel>
          )}
          {children}
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

/**
 * An open level's heading: the way back to the menu's rows, then the sub-menu's words. Each level
 * starts on its first row, the way back aside; the menu's rows start on the trigger they left.
 */
function SheetLevelHeading({ sheet }: { sheet: MenuSheet }) {
  const { back } = useUiLabels();
  const heading = React.useRef<HTMLDivElement>(null);
  const left = React.useRef<string | null>(null);
  const levelId = sheet.level?.id ?? null;
  React.useEffect(() => {
    const panel = heading.current?.parentElement;
    if (levelId) {
      left.current = levelId;
      sheet.slot?.querySelector<HTMLElement>("button:not([disabled]), [href]")?.focus();
    } else if (left.current && panel) {
      panel.querySelector<HTMLElement>(`[data-sheet-level="${CSS.escape(left.current)}"]`)?.focus();
      left.current = null;
    }
  }, [levelId, sheet.slot]);
  return (
    <div ref={heading} hidden={!sheet.level}>
      {sheet.level && (
        <MenuHeading back={{ label: back, onClick: () => sheet.setLevel(null) }}>
          <p className={MENU_TITLE_CLASS}>{sheet.level.title}</p>
        </MenuHeading>
      )}
    </div>
  );
}

/** Where an open level's rows are drawn (`DropdownMenuSubContent`). */
function SheetLevelSlot({ open }: { open: boolean }) {
  const setSlot = React.useContext(MenuSheetContext)?.setSlot;
  return <div ref={setSlot} className="flex flex-col pb-2" hidden={!open} />;
}

interface SheetRowProps {
  sheet: MenuSheet;
  render?: useRender.RenderProp;
  disabled?: boolean;
  onClick?: React.MouseEventHandler<HTMLElement>;
  closeOnClick?: boolean;
  /** A checkbox item's state: the row says it and flips it. */
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  className?: string;
  children?: React.ReactNode;
  [key: `data-${string}`]: string | undefined;
  "aria-label"?: string;
}

/**
 * An item as a sheet's row: a button (or its `render` element) whose press runs `onClick`, then
 * closes the sheet unless the item says `closeOnClick={false}`, as Base UI's items do (a checkbox
 * item stays open by default, and an `onClick` that prevents the default closes it all the same).
 * No call site holds an item's ref, so a row takes none.
 */
function SheetRow({
  sheet,
  render,
  disabled,
  onClick,
  closeOnClick,
  checked,
  onCheckedChange,
  className,
  children,
  ...props
}: SheetRowProps) {
  const checkable = checked !== undefined;
  const closes = closeOnClick ?? !checkable;
  return useRender({
    defaultTagName: "button",
    render,
    props: {
      ...props,
      ...(render ? {} : { type: "button" as const, disabled }),
      role: checkable ? "checkbox" : undefined,
      "aria-checked": checkable ? checked : undefined,
      "aria-disabled": disabled || undefined,
      "data-disabled": disabled ? "" : undefined,
      className: cn(SHEET_ROW_CLASS, className),
      onClick: (event: React.MouseEvent<HTMLElement>) => {
        if (disabled) return;
        onClick?.(event);
        if (checkable) onCheckedChange?.(!checked);
        if (closes) sheet.close();
      },
      children: checkable ? (
        <>
          <span className="flex size-5 shrink-0 items-center justify-center" aria-hidden>
            {checked && <Check />}
          </span>
          {children}
        </>
      ) : (
        children
      ),
    },
  });
}

const ITEM_CLASS =
  "data-highlighted:bg-accent data-highlighted:text-accent-foreground relative flex cursor-default items-center rounded-sm text-sm transition-colors outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50";

function DropdownMenuItem({
  className,
  variant,
  inset,
  ...props
}: WithClassName<MenuPrimitive.Item.Props> & {
  inset?: boolean;
  variant?: "default" | "destructive";
}) {
  const sheet = React.useContext(MenuSheetContext);
  if (sheet)
    return (
      <SheetRow
        sheet={sheet}
        className={cn(variant === "destructive" && DESTRUCTIVE_ITEM, className)}
        {...(props as Omit<SheetRowProps, "sheet">)}
      />
    );
  return (
    <MenuPrimitive.Item
      className={cn(
        ITEM_CLASS,
        "gap-2 px-2 py-1.5 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
        inset && "pl-8",
        variant === "destructive" && DESTRUCTIVE_ITEM,
        className,
      )}
      {...props}
    />
  );
}

/**
 * A link among the items, an `<a>` (or its `render` element, a router link). The menu closes when
 * it is followed, as after any other item: the page it opens usually leaves the menu on screen.
 */
function DropdownMenuLinkItem({
  className,
  variant,
  closeOnClick = true,
  render,
  ...props
}: WithClassName<MenuPrimitive.LinkItem.Props> & { variant?: "default" | "destructive" }) {
  const sheet = React.useContext(MenuSheetContext);
  if (sheet)
    return (
      <SheetRow
        sheet={sheet}
        closeOnClick={closeOnClick}
        className={cn(variant === "destructive" && DESTRUCTIVE_ITEM, className)}
        {...({ ...props, render: render ?? <a /> } as Omit<SheetRowProps, "sheet">)}
      />
    );
  return (
    <MenuPrimitive.LinkItem
      className={cn(
        ITEM_CLASS,
        "gap-2 px-2 py-1.5 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
        variant === "destructive" && DESTRUCTIVE_ITEM,
        className,
      )}
      closeOnClick={closeOnClick}
      render={render}
      {...props}
    />
  );
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  ...props
}: WithClassName<MenuPrimitive.CheckboxItem.Props>) {
  const sheet = React.useContext(MenuSheetContext);
  if (sheet) {
    return (
      <SheetRow
        sheet={sheet}
        checked={checked ?? false}
        className={className}
        {...(props as Omit<SheetRowProps, "sheet" | "checked">)}
      >
        {children}
      </SheetRow>
    );
  }
  return (
    <MenuPrimitive.CheckboxItem
      className={cn(ITEM_CLASS, "py-1.5 pr-2 pl-8", className)}
      checked={checked}
      {...props}
    >
      <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
        <MenuPrimitive.CheckboxItemIndicator>
          <Check className="h-4 w-4" />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  );
}

/** A heading among the items: words only, not an item (a Base UI group label needs a group). */
function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<"div"> & { inset?: boolean }) {
  const sheet = React.useContext(MenuSheetContext);
  if (sheet) return <div className={cn(SHEET_LABEL_CLASS, className)} {...props} />;
  return (
    <div
      className={cn("px-2 py-1.5 text-sm font-semibold", inset && "pl-8", className)}
      {...props}
    />
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: WithClassName<MenuPrimitive.Separator.Props>) {
  const sheet = React.useContext(MenuSheetContext);
  if (sheet) {
    return <div role="separator" className={cn("bg-border my-2 h-px", className)} />;
  }
  return (
    <MenuPrimitive.Separator className={cn("bg-muted -mx-1 my-1 h-px", className)} {...props} />
  );
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLinkItem,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
};
