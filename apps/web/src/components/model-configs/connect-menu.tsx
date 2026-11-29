// SPDX-License-Identifier: Apache-2.0

/**
 * « Connecter » a configuration (`connectChoices`) or « Reconnecter » its dead connections: one
 * option is a plain button; several are a button for the first and a menu for all.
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

export function ConnectMenu({
  action = "connect",
  options,
  variant = "outline",
}: {
  action?: "connect" | "reconnect";
  options: readonly MenuAction[];
  variant?: "default" | "outline";
}) {
  const { t } = useTranslation("settings");
  const [first] = options;
  if (!first) return null;
  const button = (
    <Button type="button" size="sm" variant={variant} onClick={first.onSelect}>
      {t(action === "connect" ? "modelConfigs.connect.action" : "modelConfigs.connect.reconnect")}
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
              variant={variant}
              className="px-2"
              aria-label={t("modelConfigs.connect.more")}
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
