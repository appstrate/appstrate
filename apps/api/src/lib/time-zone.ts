// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";

/**
 * An IANA time zone, canonicalized: an `Area/Location` name or `UTC`. The other spellings `Intl`
 * takes do not mean the same to Postgres: it reads `+02:00` with the sign inverted (POSIX), and
 * `CET` or `EST` as a fixed offset, without daylight saving. A name only `Intl` knows passes: the
 * query that binds it answers `isUnknownTimeZone` (`db-helpers.ts`).
 */
export const ianaTimeZone = z.string().transform((name, ctx) => {
  if (name === "UTC" || name.includes("/")) {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
    } catch {
      // Refused below.
    }
  }
  ctx.addIssue({ code: "custom", message: "must be an IANA time zone (`Europe/Paris`, `UTC`)" });
  return z.NEVER;
});
