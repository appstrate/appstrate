// SPDX-License-Identifier: Apache-2.0

/**
 * Write the OpenAPI document of this checkout to a file.
 *
 * The public API reference (docs/web) is generated from it at build time, so
 * the site documents the commit it is built from rather than whatever a live
 * instance happens to run. The document is assembled exactly like
 * `generate-api-types.ts` assembles it: the core spec plus the contribution of
 * every module in the tree, found on the filesystem (not through `MODULES`),
 * which is also the operation set the production instance serves.
 *
 * Usage: bun scripts/export-openapi.ts <output.json>
 */

import "./lib/openapi-build-env.ts";
import { buildOpenApiSpec } from "../apps/api/src/openapi/index.ts";
import { collectModuleOpenApi } from "./lib/module-openapi.ts";

const output = process.argv[2];
if (!output) {
  process.stderr.write("usage: bun scripts/export-openapi.ts <output.json>\n");
  process.exit(1);
}

const { paths, componentSchemas, tags } = await collectModuleOpenApi();
const spec = buildOpenApiSpec(paths, componentSchemas, tags);
await Bun.write(output, `${JSON.stringify(spec, null, 2)}\n`);

process.stdout.write(
  `OpenAPI ${spec.openapi}: ${Object.keys(spec.paths).length} paths -> ${output}\n`,
);
// Importing the modules opens handles (timers, pools) that would keep the
// process alive; the document is written, so leave.
process.exit(0);
