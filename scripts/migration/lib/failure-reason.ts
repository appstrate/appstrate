// SPDX-License-Identifier: Apache-2.0

import { DrizzleQueryError } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";

/** What went wrong: of a refused query the database's own words, not its SQL nor its values. */
export const reasonOf = (error: unknown): string =>
  getErrorMessage(error instanceof DrizzleQueryError ? (error.cause ?? error) : error);
