// SPDX-License-Identifier: Apache-2.0

/**
 * The SPA's no-DOM component harness, and the typed row fixture that goes with
 * it.
 *
 * The web test runner has no jsdom: a component under test is rendered with
 * `renderToStaticMarkup` and asserted on its HTML. Five suites carried their
 * own copy of the provider stack and the same two entity unescapes; three also
 * carried a `FileDto` literal ending in `as unknown as FileDto`, which is the
 * opposite of a typed fixture — the cast made the literal survive any change to
 * the generated wire type instead of failing the build the way a real value
 * would.
 */

import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n, { i18nReady } from "../i18n.ts";
import { TranslatedUiLabels } from "../components/translated-ui-labels.tsx";
import type { FileDto } from "../hooks/use-files.ts";
import type { RouteHandle } from "../hooks/use-route-handle.ts";

// A component drawn before its texts are there suspends, and nothing waits for it here.
await i18nReady;

/**
 * Render `node` inside the providers the run/agent surfaces need: a query
 * client (panels wire delete/keep mutations on mount), i18n and the design system's translated
 * strings, a data router and the app's one tooltip provider (a `Tooltip` throws without it).
 * Providers emit no markup of their own, so a component that needs only one of
 * them renders identically here.
 *
 * `renderToStaticMarkup` escapes the apostrophes and quotes the French copy is
 * full of; they are decoded back so an assertion can be written with the
 * literal bundle string instead of a hand-escaped copy that drifts from it.
 *
 * Pass `queryClient` when the test seeds the cache (`qc.setQueryData(...)`)
 * before rendering. `node` is the element of the router's one route, which carries
 * `handle`: what the route tree declares at the address, for a node reading it
 * (`useRouteHandle`; `routeHandleAt` gives the tree's), none by default.
 */
export function render(
  node: ReactElement,
  options: { queryClient?: QueryClient; initialEntries?: string[]; handle?: RouteHandle } = {},
): string {
  const { initialEntries, handle } = options;
  return renderToStaticMarkup(
    <QueryClientProvider client={options.queryClient ?? new QueryClient()}>
      <I18nextProvider i18n={i18n}>
        <TranslatedUiLabels>
          <TooltipProvider>
            <RouterProvider
              router={createMemoryRouter([{ path: "*", handle, element: node }], {
                initialEntries,
              })}
            />
          </TooltipProvider>
        </TranslatedUiLabels>
      </I18nextProvider>
    </QueryClientProvider>,
  )
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"');
}

/**
 * {@link render} at an Organization-shell address of the test organization (`acme`), for a
 * component only the organization's shells draw: the addresses it builds name the organization,
 * and the Studio's the remembered scope (« Tous les espaces » with none). The slug stays
 * unresolved unless the test teaches it (`renderAtAddress`).
 */
export function renderInOrganization(
  node: ReactElement,
  options: { queryClient?: QueryClient } = {},
): string {
  return render(node, { ...options, initialEntries: ["/o/acme/catalogue/agent"] });
}

/**
 * A complete `FileDto` row — every field the generated schema requires, with
 * defaults that describe an ordinary readable agent output.
 *
 * Typed, not cast: add a required field to `/api/files`' item schema and this
 * builder stops compiling, which is the whole point. Suites override the
 * handful of fields their case turns on.
 */
export function fileFixture(overrides: Partial<FileDto> & { name: string }): FileDto {
  const id = overrides.id ?? `file_${overrides.name}`;
  return {
    object: "file",
    id,
    uri: `appfile://${id}`,
    purpose: "agent_output",
    spaceId: "spc_1",
    runId: null,
    chat_session_id: null,
    packageId: "@acme/reporter",
    agent_name: null,
    mime: "text/plain",
    size: 12,
    capabilities: {
      metadata: true,
      download: true,
      preview: false,
      keep: false,
      delete: false,
    },
    preview_kind: null,
    expiresAt: null,
    createdAt: "2026-07-01T10:00:00.000Z",
    ...overrides,
  };
}
