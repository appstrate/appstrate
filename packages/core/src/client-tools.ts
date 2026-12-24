// SPDX-License-Identifier: Apache-2.0

/**
 * Client tools: the tools the application calling an agent declares, and executes itself. A call
 * to one is handed over to that application, and ends the run.
 */

import { z } from "zod";

export const clientToolSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().optional(),
  /** JSON Schema of the call's arguments. */
  parameters: z.record(z.string(), z.unknown()),
  /** Kept as the application sent it, to be given back to it: no loop reads it. */
  strict: z.boolean().optional(),
});
export type ClientTool = z.infer<typeof clientToolSchema>;
