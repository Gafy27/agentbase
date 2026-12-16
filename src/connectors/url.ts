// An https address a person gives (a self-managed forge's base URL). It carries no user name or password.

import { z } from "zod";

export const UserUrl = z.url({ protocol: /^https$/ }).max(2048).refine((text) => {
  try {
    const url = new URL(text);
    return url.username === "" && url.password === "";
  } catch {
    return false; // the base check reports a text that is not a URL
  }
}, "must not carry a user name or password");
