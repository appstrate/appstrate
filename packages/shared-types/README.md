# @appstrate/shared-types

TypeScript types that the web app (`apps/web`) and the API (`apps/api`) share, so that both read the
same shapes on the wire.

## Contents

| Group       | Examples                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| Database    | `UserProfile`, re-exported from the Drizzle schema                                                    |
| Wire shapes | `RunWireDto` and `EnrichedRun`, `ScheduleWireDto` and `EnrichedSchedule`, `ListEnvelope<T>`           |
| Responses   | `AgentListItem`, `AgentDetail`, `OrgPackageItem`, `AppConfig`, `AppConfigFeatures`                    |
| Integration | `IntegrationSummary`, `IntegrationConnection`, `IntegrationCandidate`, `IntegrationPin`               |
| Headless    | `SpaceInfo`, `EndUserInfo`, `ApiKeyInfo`                                                              |
| Members     | `OrgRole`, `ASSIGNABLE_ORG_ROLES`, `assignableRolesForMember()`, `canRemoveMember()`, `canLeaveOrg()` |

## Member management rules

- An invitation or an OIDC `signupRole` may grant `guest`, `member` or `admin`, never `owner`.
- A role change by an owner may target any role, `owner` included.
- Only an owner changes or removes an owner. An admin manages guests and members.
- Nobody manages themselves.
- The last owner cannot leave the organization.

## Usage

```typescript
import type { AgentDetail, EnrichedRun } from "@appstrate/shared-types";
```

## Dependencies

- `@appstrate/db`: types from the Drizzle schema.
- `@appstrate/core`: shared types and the role list.
