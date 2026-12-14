// The registry of client profiles. A new client is one file here and one in docs/acp-clients.md; the profile id enum is read from this list.

import { z } from "zod";
import { generic } from "./generic.ts";
import { ProfileData, type ClientProfile } from "./profile.ts";
import { t3code } from "./t3code.ts";
import { zed } from "./zed.ts";

const checked = (profile: ClientProfile): ClientProfile => {
  ProfileData.parse(profile);
  return profile;
};

export const profiles: readonly ClientProfile[] = [generic, t3code, zed].map(checked);
export const ProfileId = z.enum(profiles.map((p) => p.id));
export type ProfileId = z.infer<typeof ProfileId>;
export const DEFAULT_PROFILE: ProfileId = generic.id;

/** The profile with this id. The id comes from ProfileId, so it is always found. */
export const profileOf = (id: ProfileId): ClientProfile => {
  const found = profiles.find((p) => p.id === id);
  if (!found) throw new Error(`no profile named ${id}`);
  return found;
};
