// SPDX-License-Identifier: Apache-2.0

import { authStore } from "../stores/auth-store";
import { clearPendingPairings } from "../stores/pairing-store";
import { forgetScopeMemory } from "../stores/scope-memory-store";
import { exitViewAs } from "../stores/view-as-store";
import { queryClient } from "./query-client";
import { learnOrgSlugs } from "./request-scope";
import { rememberSignedIn } from "./session-read";

/**
 * Session teardown: nothing of the ended session (user, cached answers,
 * last organization, acting space, organization slugs, persona) may ride the next one's requests.
 */
export function clearSession(): void {
  rememberSignedIn(false);
  authStore.setState({ user: null, profile: null, loading: false });
  queryClient.clear();
  forgetScopeMemory();
  // The ended session's organizations: their slugs must not resolve for the next account.
  learnOrgSlugs([]);
  clearPendingPairings();
  // Here rather than at the sign-out button: the OIDC branch navigates away
  // first, and a session lost mid-flight never passes through a button.
  exitViewAs();
}
