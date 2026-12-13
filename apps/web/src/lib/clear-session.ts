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
 * Nothing of the ended session may ride the next one's requests. `onPurpose`: the reader signed
 * out, so the address they were reading is not one to come back to (another account may sign in).
 */
export function clearSession({ onPurpose = false }: { onPurpose?: boolean } = {}): void {
  rememberSignedIn(false);
  authStore.setState({ user: null, profile: null, loading: false, signedOutOnPurpose: onPurpose });
  queryClient.clear();
  cacheOrgStore.setState({ orgId: null });
  forgetScopeMemory();
  learnOrgSlugs([]);
  clearPendingPairings();
  // Here rather than at the sign-out button: the OIDC branch navigates away
  // first, and a session lost mid-flight never passes through a button.
  exitViewAs();
}
