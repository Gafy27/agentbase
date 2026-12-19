// The API's bearer tokens. A token is shown once, when it is made; the server keeps only its SHA-256 (src/storage/store.ts apiTokens).

import { randomBytes } from "node:crypto";
import { RANDOM_BYTES } from "../config.ts";

export const newApiToken = (): string => randomBytes(RANDOM_BYTES).toString("base64url");
