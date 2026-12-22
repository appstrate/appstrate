// SPDX-License-Identifier: Apache-2.0

/**
 * The credential of a turn no request started (`run-wake.ts`): it names an entry of this process's
 * memory that lives only while its one dispatch runs. It proves the user alone; the auth pipeline
 * reads the organization role and every permission live (`deferOrgResolution`).
 */

import { randomBytes } from "node:crypto";
import type { AuthStrategy } from "@appstrate/core/module";

const PREFIX = "chatwake_";
const AUTH_METHOD = "chat-wake";
const WOKEN_SESSION_EXTRA = "wokenChatSessionId";

interface Wake {
  user: { id: string; email: string; name: string };
  sessionId: string;
}

const dispatching = new Map<string, Wake>();

export async function withWakeBearer<T>(
  wake: Wake,
  dispatch: (authorization: string) => Promise<T>,
): Promise<T> {
  const token = `${PREFIX}${randomBytes(32).toString("base64url")}`;
  dispatching.set(token, wake);
  try {
    return await dispatch(`Bearer ${token}`);
  } finally {
    dispatching.delete(token);
  }
}

export const chatWakeStrategy: AuthStrategy = {
  id: AUTH_METHOD,
  async authenticate({ headers }) {
    const authorization = headers.get("authorization");
    if (!authorization?.startsWith(`Bearer ${PREFIX}`)) return null;
    const wake = dispatching.get(authorization.slice("Bearer ".length));
    if (!wake) return null;
    return {
      user: wake.user,
      authMethod: AUTH_METHOD,
      principalKind: "user",
      permissions: [],
      deferOrgResolution: true,
      extra: { [WOKEN_SESSION_EXTRA]: wake.sessionId },
    };
  },
};

export function wokenSessionOf(authExtra: Record<string, unknown> | undefined): string | undefined {
  const sessionId = authExtra?.[WOKEN_SESSION_EXTRA];
  return typeof sessionId === "string" ? sessionId : undefined;
}
