# @appstrate/env

The schema of the platform's environment variables. Every variable is declared here with Zod and
checked at boot.

## Usage

```typescript
import { getEnv } from "@appstrate/env";

const env = getEnv(); // validated once, then cached; an invalid value stops the process
env.BETTER_AUTH_SECRET; // string, required
env.DATABASE_URL; // string | undefined: unset means embedded PGlite
env.LOG_LEVEL; // "debug" | "info" | "warn" | "error", default "info"
env.PORT; // number, default 3000
```

An empty value counts as unset, so the default applies.

## Add a variable

1. Declare the Zod field in `src/index.ts`.
2. Add it to the root `.env.example`, with a comment.
3. Add its row to [`docs/ENV.md`](../../docs/ENV.md).
4. Run `bun run verify:env-docs`.

[`docs/ENV.md`](../../docs/ENV.md) lists every variable and what it does. This file does not repeat
that list.
