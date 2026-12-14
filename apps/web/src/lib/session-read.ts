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

/** A read throws when it proves nothing (no answer, a failure that may change); `null` is an answer. */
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

/** A refusal the server answered (no session, no profile) reads as none; any other failure is rethrown. */
function noneIfRefused<T>(read: () => Promise<T | null>): Promise<T | null> {
  return read().catch((err: unknown) => {
    if (isTransientError(err)) throw err;
    return null;
  });
}

/**
 * Expected: session and profile together, and a cookie that yields no session
 * is dropped (`get-session` does not clear it). Otherwise: the session alone.
 * A read that proves nothing rejects, dropping nothing.
 */
export async function readSession<User, Profile>(
  expected: boolean,
  reads: SessionReads<User, Profile>,
): Promise<{ user: User; profile: Profile } | null> {
  const [user, eagerProfile] = await Promise.all([
    noneIfRefused(reads.getSession),
    expected ? noneIfRefused(reads.getProfile) : null,
  ]);
  if (!user) {
    if (expected) await reads.dropCookies();
    return null;
  }
  const profile = expected ? eagerProfile : await noneIfRefused(reads.getProfile);
  if (!profile) {
    await reads.dropCookies();
    return null;
  }
  return { user, profile };
}
