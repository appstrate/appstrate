// SPDX-License-Identifier: Apache-2.0

/**
 * The app's tree rendered at an address. Signed in, the organization gate: an org-less entry page's
 * unknown address is said not to exist without waiting for the organization list; any other
 * address is no page to a reader of no organization. Signed out, the signed-out tree.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installThemeEnv } from "../../test/theme-env.ts";

// The Instance shell, eager in its tables, reads the theme store on import.
installThemeEnv({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n } = await import("../../i18n.ts");
// The e-mail check's copy.
await i18n.loadNamespaces(["settings"]);
const { TranslatedUiLabels } = await import("../../components/translated-ui-labels.tsx");
const { orgKeys } = await import("../../lib/query-keys.ts");
const { appRoutes } = await import("../session.tsx");
const { authStore } = await import("../../stores/auth-store.ts");
// Read on import only; rendered, the toaster would take the stub for a browser's document.
Reflect.deleteProperty(globalThis, "document");

const NOT_FOUND = "Cette page n'existe pas ici.";
/** `BootScreen`: the one placeholder the gate draws while the list loads. */
const BOOT = '<div class="flex min-h-dvh items-center justify-center">';

type Orgs = "loading" | "none";

const never = () => {};

const SIGNED_IN = { id: "u_1", email: "u@example.test", emailVerified: true };

function renderAt(url: string, orgs: Orgs, user: typeof SIGNED_IN | null = SIGNED_IN): string {
  const queryClient = new QueryClient();
  if (orgs === "none") queryClient.setQueryData(orgKeys.all, []);
  // A read that never answers: the list is loading.
  else void queryClient.prefetchQuery({ queryKey: orgKeys.all, queryFn: () => new Promise(never) });
  const router = createMemoryRouter(appRoutes(true), { initialEntries: [url] });
  // Zustand reads its initial snapshot during server rendering.
  const auth = spyOn(authStore, "getInitialState").mockReturnValue({
    ...authStore.getInitialState(),
    user,
    loading: false,
  });
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <TranslatedUiLabels>
            <TooltipProvider>
              <RouterProvider router={router} />
            </TooltipProvider>
          </TranslatedUiLabels>
        </I18nextProvider>
      </QueryClientProvider>,
    )
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"');
  } finally {
    auth.mockRestore();
  }
}

describe("OrgGate", () => {
  it("says an org-less entry page's unknown address does not exist, the list still loading", () => {
    const html = renderAt("/onboarding/typo", "loading");
    expect(html).toContain(NOT_FOUND);
    expect(html).not.toContain(BOOT);
  });

  it("draws no page at any other address to a reader of no organization", () => {
    // The gate sends the reader to the onboarding (`<Navigate>`): the frame's toaster alone is drawn.
    const html = renderAt("/no-such-page", "none");
    expect(html.replace(/<section aria-label="Notifications[^>]*><\/section>/, "")).toBe("");
  });
});

describe("the session's tree", () => {
  it("draws the signed-out reader's at the address the signed-in tree also matches", () => {
    expect(renderAt("/verify-email?email=a@example.test", "none", null)).toContain(
      "Vérifiez votre email",
    );
  });
});
