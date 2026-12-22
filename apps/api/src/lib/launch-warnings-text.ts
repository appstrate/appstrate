// SPDX-License-Identifier: Apache-2.0

/** What a model is told of the `warnings` of a launch, by every tool and prompt that returns them. */

import {
  CONNECTION_RESOLUTION_WARNING_CODES,
  RUN_LAUNCH_WARNING_CODES,
} from "@appstrate/core/integration";

const codeList = (codes: readonly string[]): string => codes.map((c) => `\`${c}\``).join(", ");

export const WARNING_CODES_PHRASE = codeList(CONNECTION_RESOLUTION_WARNING_CODES);

/** One code is an integration used, the others absent. */
export const SERVED_WITHOUT_CONNECTION_DISTINCTION =
  "`integration_served_without_connection` alone means the run used the integration without " +
  "an account (its tools that need one may have failed); every other code means the run " +
  "started without it";

/** The `warnings` of a `start_run` result, in both tools' descriptions. */
export const START_RUN_WARNINGS_PHRASE =
  "`warnings` (`[]` when none) names declared integrations, each with the code that state raises " +
  `as an error on a required integration (${WARNING_CODES_PHRASE}; \`integration_unbound\` alone: ` +
  `a pin or override bound none): ${SERVED_WITHOUT_CONNECTION_DISTINCTION}; and ` +
  `${codeList(RUN_LAUNCH_WARNING_CODES)} (\`field\` \`skills.<id>\`): the run started, but no ` +
  "integration it declares gives it a workspace, so that skill's scripts cannot run";
