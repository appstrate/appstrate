// SPDX-License-Identifier: Apache-2.0

import { LOCAL_STORAGE_KEYS, createLocalStore } from "@appstrate/ui/local-storage";
import { isTransientError } from "../api/errors";

const signedIn = createLocalStore(LOCAL_STORAGE_KEYS.signedIn, {
  parse: (raw) => raw !== null,
  serialize: (value) => (value ? "1" : null),
});

/** Whether the next boot should expect a session: the cookie itself is httpOnly. */
export function sessionExpected(): boolean {
  return signedIn.read();
}

/** Set on a session and before any sign-in attempt. A hint: a stale value corrects itself in one boot. */
export function rememberSignedIn(value: boolean): void {
  signedIn.write(value);
}

/** A read throws when it failed; `null` is the server's answer "none". */
export interface SessionReads<User, Profile> {
  getSession: () => Promise<User | null>;
  getProfile: () => Promise<Profile | null>;
  dropCookies: () => Promise<void>;
}

/** Better Auth's session read: `null` data is its answer "no session", an `error` a read that failed. */
export function sessionUser<User>(result: {
  data: { user: User } | null;
  error: { status: number } | null;
}): User | null {
  if (result.error) throw new Error(`get-session failed with ${result.error.status}`);
  return result.data?.user ?? null;
}

/** A profile the server refused reads as none; a failure that may change (no answer, 5xx) is rethrown. */
function noneIfRefused<T>(read: () => Promise<T | null>): Promise<T | null> {
  return read().catch((err: unknown) => {
    if (isTransientError(err)) throw err;
    return null;
  });
}

/**
 * Expected: session and profile asked together, and a cookie that yields no session
 * is dropped (`get-session` does not clear it) whatever the profile read gives.
 * Otherwise: the session alone. A read that proves nothing rejects, dropping nothing.
 */
export async function readSession<User, Profile>(
  expected: boolean,
  reads: SessionReads<User, Profile>,
): Promise<{ user: User; profile: Profile } | null> {
  const session = reads.getSession();
  const eagerProfile = expected ? noneIfRefused(reads.getProfile) : null;
  // Unread when there is no session: its failure then proves nothing.
  eagerProfile?.catch(() => {});
  const user = await session;
  if (!user) {
    if (expected) await reads.dropCookies();
    return null;
  }
  const profile = await (eagerProfile ?? noneIfRefused(reads.getProfile));
  if (!profile) {
    await reads.dropCookies();
    return null;
  }
  return { user, profile };
}
