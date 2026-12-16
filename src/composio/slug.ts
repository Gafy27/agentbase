// A tool is a Composio toolkit slug, as Composio names it (for example `gmail`). The person types it in the CLI or the desktop app; the
// server checks its shape here and its existence with Composio (ToolRouter.toolkitExists). There is no catalog in the config.

import { z } from "zod";

/** A toolkit slug: lowercase letters, digits, dashes and underscores. It becomes part of a URL path and a config key, so no other form. */
export const ToolSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, "a Composio toolkit slug: lowercase letters, digits, dashes and underscores, for example gmail");
