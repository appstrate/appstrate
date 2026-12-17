// SPDX-License-Identifier: Apache-2.0

import { createStore } from "zustand/vanilla";
import type { UserProfile } from "@appstrate/shared-types";

/**
 * `GET /api/profile` does not serialize the DB row's `createdAt`/`updatedAt`
 * (and the SPA never reads them), so the store holds only the fields the
 * server actually returns — no fabricated timestamps.
 */
export type AuthProfile = Omit<UserProfile, "createdAt" | "updatedAt"> & {
  /** `can_create_org`: whether `POST /api/orgs` would accept this user. */
  canCreateOrg: boolean;
};

interface AuthState {
  user: { id: string; email: string; emailVerified: boolean; name?: string } | null;
  profile: AuthProfile | null;
  loading: boolean;
  /**
   * The last session ended because the reader signed out (`clearSession({ onPurpose: true })`), not
   * because it was lost: the signed-out page then hands the login no address to come back to.
   */
  signedOutOnPurpose: boolean;
}

export const authStore = createStore<AuthState>()(() => ({
  user: null,
  profile: null,
  loading: true,
  signedOutOnPurpose: false,
}));
