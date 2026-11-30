// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext } from "react";

/** Hosts can translate a key alone or supply interpolation values. */
export interface Translate<Values> {
  (key: string): string;
  (key: string, values: Values): string;
}

/**
 * The few strings the primitives of this package render themselves (the copy button, a dialog's close button, an
 * explanation's ⓘ button, the sidebar's screen-reader chrome, the integration stack's names). The package carries no
 * i18n runtime: the host application provides its translations once, at its
 * root, and every primitive reads them from there. English is the default.
 */
interface UiLabels {
  close: string;
  /** The way back from a menu's level to the one above it. */
  back: string;
  sidebar: string;
  sidebarDescription: string;
  toggleSidebar: string;
  breadcrumb: string;
  breadcrumbMore: string;
  copy: string;
  copied: string;
  copyFailed: string;
  moreInfo: string;
  /** The integration stack's tooltip heading. */
  integrations: string;
  /** The integration stack's accessible name, over its comma-separated names. */
  integrationsNamed: (names: string) => string;
  /** An integration of the stack not active in the space. */
  integrationInactive: (name: string) => string;
}

export const UiLabelsContext = createContext<UiLabels>({
  close: "Close",
  back: "Back",
  sidebar: "Sidebar",
  sidebarDescription: "Displays the mobile sidebar.",
  toggleSidebar: "Toggle Sidebar",
  breadcrumb: "Breadcrumb",
  breadcrumbMore: "More items",
  copy: "Copy",
  copied: "Copied",
  copyFailed: "Could not copy: the browser refused access to the clipboard.",
  moreInfo: "More information",
  integrations: "Integrations",
  integrationsNamed: (names) => `Integrations: ${names}`,
  integrationInactive: (name) => `${name} (not active in this space)`,
});

export function useUiLabels(): UiLabels {
  return useContext(UiLabelsContext);
}
