// SPDX-License-Identifier: Apache-2.0

/**
 * The Instance shell, layout of the Instance tables (`routes/instance.tsx`): every address that
 * names no organization outside `/account` — signing in and up, a password reset, a magic link,
 * claiming the instance, an invitation, the e-mail check, the welcome, the steps before an
 * organization exists, and an address that does not exist. No left column: the shared
 * `ShellHeader`, led by the brand (a link home), then the page's trail; at its end the signed-in
 * person's menu, or the theme for a visitor; under it the narrow centred column of a form.
 */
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

/** The brand, where Work draws its sidebar's opener: the way home. */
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

/**
 * `children` stands for the outlet where a gate, not a route, decides the page: an `/o/<org>`
 * address naming no organization of the reader's is said here (`OrgScopeGate`'s `unknown`), no
 * organization being there to draw its shell around it.
 */
export function InstanceShell({ children }: { children?: ReactNode }) {
  const { user } = useAuth();
  return (
    <ShellFrameProvider>
      <div className="bg-canvas flex min-h-dvh flex-col">
        <ShellHeader
          leading={<BrandLink />}
          // Signed in, the person's menu (theme, help, sign-out); signed out, the theme alone.
          trailing={user ? <NavUser variant="minimal" /> : <ThemeToggle />}
        />
        <main className={cn("flex-1", NARROW_PAGE_COLUMN)}>{children ?? <Outlet />}</main>
      </div>
    </ShellFrameProvider>
  );
}
