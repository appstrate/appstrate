// SPDX-License-Identifier: Apache-2.0

/**
 * « Connecter » a configuration, one button whatever its ways to connect (the connect step asks
 * which: `ConnectSteps`), or « Reconnecter » its dead connections: one is a plain button;
 * several are a button for the first and a menu for all.
 */

import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { ButtonGroup } from "@appstrate/ui/components/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import type { MenuAction } from "@/lib/menu-action";

/** Reads « Connecter », named « Connecter « label » » for assistive technology (a page lists several). */
export function ConnectButton({
  label,
  onConnect,
  variant = "outline",
}: {
  /** The configuration it connects. */
  label: string;
  onConnect: () => void;
  variant?: "default" | "outline";
}) {
  const { t } = useTranslation("settings");
  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      onClick={onConnect}
      aria-label={t("modelConfigs.connect.title", { label })}
    >
      {t("modelConfigs.connect.action")}
    </Button>
  );
}

/** One option per dead connection (`reconnectOptions`). */
export function ReconnectMenu({ options }: { options: readonly MenuAction[] }) {
  const { t } = useTranslation("settings");
  const [first] = options;
  if (!first) return null;
  const button = (
    <Button
      type="button"
      size="sm"
      variant="default"
      onClick={first.onSelect}
      aria-label={t("modelConfigs.connect.reconnectOne", { label: first.label })}
    >
      {t("modelConfigs.connect.reconnect")}
    </Button>
  );
  if (options.length === 1) return button;
  return (
    <ButtonGroup>
      {button}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              size="sm"
              variant="default"
              className="px-2"
              aria-label={t("modelConfigs.connect.reconnectMore")}
            />
          }
        >
          <ChevronDown />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-64">
          {options.map((option) => (
            <DropdownMenuItem key={option.id} onClick={option.onSelect}>
              <option.icon />
              {option.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
}
