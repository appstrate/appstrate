// SPDX-License-Identifier: Apache-2.0

import { authStore } from "../stores/auth-store";
import { clearPendingPairings } from "../stores/pairing-store";
import { forgetScopeMemory } from "../stores/scope-memory-store";
import { exitViewAs } from "../stores/view-as-store";
import { cacheOrgStore } from "./cache-org";
import { queryClient } from "./query-client";
import { learnOrgSlugs } from "./request-scope";
import { rememberSignedIn } from "./session-read";

/**
 * Session teardown: nothing of the ended session (user, cached answers,
 * last organization, organization slugs, persona) may ride the next one's requests, and the emptied
 * cache answers for no organization.
 * `onPurpose`: the reader signed out. The address they were reading is then not one to come back
 * to (the next sign-in may be another account); a session lost on its own (expiry, the boot
 * resync) keeps it.
 */
export function clearSession({ onPurpose = false }: { onPurpose?: boolean } = {}): void {
  rememberSignedIn(false);
  authStore.setState({ user: null, profile: null, loading: false, signedOutOnPurpose: onPurpose });
  queryClient.clear();
  cacheOrgStore.setState({ orgId: null });
  forgetScopeMemory();
  // The ended session's organizations: their slugs must not resolve for the next account.
  learnOrgSlugs([]);
  clearPendingPairings();
  // Here rather than at the sign-out button: the OIDC branch navigates away
  // first, and a session lost mid-flight never passes through a button.
  exitViewAs();
}
