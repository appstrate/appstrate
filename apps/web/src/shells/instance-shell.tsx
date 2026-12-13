// SPDX-License-Identifier: Apache-2.0

/** The Instance shell: no left column, the header led by the brand over a form's narrow column. */
import type { ReactNode } from "react";
import { Link, Outlet } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { NavUser } from "../components/nav-user";
import { ShellFrameProvider } from "../components/shell-header-slots";
import { ShellHeader } from "../components/shell-header";
import { ThemeToggle } from "../components/theme-toggle";
import { useAuth } from "../hooks/use-auth";
import { NARROW_PAGE_COLUMN } from "../lib/page-column";
import { useTheme } from "../stores/theme-store";

function BrandLink() {
  const { t } = useTranslation("common");
  const { resolvedTheme } = useTheme();
  return (
    <Link to="/" aria-label={t("nav.home")} className="-ml-1 flex shrink-0 items-center px-1">
      <img
        src={resolvedTheme === "dark" ? "/logo-dark.svg" : "/logo-light.svg"}
        alt="Appstrate"
        className="h-6 w-auto"
      />
    </Link>
  );
}

/** `children` replaces the outlet where a gate decides the page (`OrgScopeGate`'s `unknown`). */
export function InstanceShell({ children }: { children?: ReactNode }) {
  const { user } = useAuth();
  return (
    <ShellFrameProvider>
      <div className="bg-canvas flex min-h-dvh flex-col">
        <ShellHeader
          leading={<BrandLink />}
          trailing={user ? <NavUser variant="minimal" /> : <ThemeToggle />}
        />
        <main className={cn("flex-1", NARROW_PAGE_COLUMN)}>{children ?? <Outlet />}</main>
      </div>
    </ShellFrameProvider>
  );
}
