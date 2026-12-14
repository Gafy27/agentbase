// The generic profile: any ACP client, with no client-specific defaults. A new compliant client works with it before it has a profile.

import { PermissionMode } from "../../agent/approvals.ts";
import { keepCwd, type ClientProfile } from "./profile.ts";

export const generic: ClientProfile = { id: "generic", defaults: { permissions: PermissionMode.enum.ask }, normalizeCwd: keepCwd };
