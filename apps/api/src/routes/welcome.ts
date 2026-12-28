// SPDX-License-Identifier: Apache-2.0

import { Hono } from "hono";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { z } from "zod";
import type { AppEnv } from "../types/index.ts";
import { forbidden, unauthorized } from "../lib/errors.ts";
import { isUserPrincipal } from "../lib/principal.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import { setDisplayName } from "../services/profile.ts";

export const welcomeSetupSchema = z
  .object({
    displayName: z.string().overwrite(toPgSafe).max(100).optional(),
  })
  .strict();

const router = new Hono<AppEnv>();

// POST /api/welcome/setup — set display name after invitation
router.post("/welcome/setup", async (c) => {
  // Same-class as PATCH /api/profile: this mutates
  // the BA-owned `user.name`, so it answers to the person's own credential
  // only; a delegate must not be able to rename them.
  if (!isUserPrincipal(c)) {
    throw forbidden("Only the user's own credential can complete dashboard onboarding");
  }
  const currentUser = c.get("user");
  if (!currentUser?.id) {
    throw unauthorized("Not authenticated");
  }

  const data = await readJsonBody(c, welcomeSetupSchema);

  // Update display name if provided
  if (data.displayName?.trim()) {
    await setDisplayName(currentUser.id, data.displayName.trim());
  }

  // 204: onboarding ack, no resource to return (the profile lives under
  // GET /api/profile and the frontend redirects without reading a body).
  return c.body(null, 204);
});

export default router;
