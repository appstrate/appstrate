// SPDX-License-Identifier: Apache-2.0

import { i18nReady } from "./i18n";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import {
  TRANSCRIPT_PROSE_CLASS,
  TranscriptMarkdownContext,
} from "@appstrate/ui/transcript/transcript-markdown";
import { appRoutes } from "./routes/session";
import { TranslatedUiLabels } from "./components/translated-ui-labels";
import { markdownChunk } from "./components/markdown-chunk";
import { markdownIn } from "./components/transcript-markdown";
import { queryClient } from "./lib/query-client";
import { startAuthBootstrap } from "./hooks/use-auth";
import { sessionExpected } from "./lib/session-read";
import { primeOrgList } from "./hooks/use-org";
import { primeSpaceList } from "./hooks/use-spaces";
import { clearChunkReloadFlag, reloadOnceForChunkError } from "./lib/chunk-reload";
import { warmChunk, warmupPending } from "./lib/chunk-warmup";
import "./stores/theme-store";
import "./stores/activity-auto-open-store";
import "./styles.css";

// A failed dynamic-import preload is typically a stale hashed chunk after a redeploy:
// hard-reload once (the sessionStorage guard in reloadOnceForChunkError prevents loops).
window.addEventListener("vite:preloadError", (event) => {
  // A failed WARM-UP (`lib/chunk-warmup.ts`) must not reload: it would loop, since the
  // one-shot guard is cleared on every successful boot, before this rejection lands.
  if (warmupPending()) {
    event.preventDefault();
    return;
  }
  if (reloadOnceForChunkError()) {
    event.preventDefault();
  }
});

// The session, `GET /api/profile` and `GET /api/orgs` share no data and authenticate on
// the cookie alone: kick them before React mounts so they run in parallel. `GET /api/spaces`
// starts once the org list resolves the organization the address names (`primeSpaceList`):
// the Work shell's scope gate and every permission verdict wait on it.
startAuthBootstrap();
if (sessionExpected()) primeSpaceList(primeOrgList());

// Warm the lazy chunks of the chat (assistant-ui, react-markdown) in parallel with the
// fetches above. Gated on the same flag as the route in `routes/work.tsx`; the config is injected
// synchronously by the server.
if (window.__APP_CONFIG__?.features?.chat) {
  warmChunk(() => import("./modules/chat/chat-page"));
  warmChunk(markdownChunk.load);
}

// What the model wrote, wherever the app draws a transcript: a run's Journal, the chat and the runs
// nested in either.
const transcriptMarkdown = markdownIn(TRANSCRIPT_PROSE_CLASS);

// Wait for the language's namespaces so the UI never flashes raw keys; render anyway on failure.
void i18nReady
  .catch(() => undefined)
  .then(() => {
    // Boot reached: clear the one-shot guard so a future redeploy can auto-recover.
    clearChunkReloadFlag();
    // The app's one data router, created once: its tree reads only the config the server injects.
    const router = createBrowserRouter(appRoutes(!!window.__APP_CONFIG__?.features?.oidc));
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TranslatedUiLabels>
            <TooltipProvider>
              <TranscriptMarkdownContext value={transcriptMarkdown}>
                <RouterProvider router={router} />
              </TranscriptMarkdownContext>
            </TooltipProvider>
          </TranslatedUiLabels>
        </QueryClientProvider>
      </StrictMode>,
    );
  });
