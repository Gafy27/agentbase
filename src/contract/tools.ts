// Tools: Composio toolkits a person enables for their agents. A tool is named by its toolkit slug.

import { z } from "zod";

export const ToolSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const ToolParams = z.object({ id: z.string().min(1) });

/** GET /tools and /tools/connected: a tool by its slug. */
export const ToolRow = z.object({ tool: ToolSlug });
export const ToolRows = z.array(ToolRow);

/** GET /tools/catalog: a toolkit Composio has, with its logo and a line about it when Composio gives them. */
export const CatalogToolkit = z.object({ slug: ToolSlug, name: z.string().min(1), logo: z.string().nullable(), description: z.string().nullable() });
export const CatalogToolkits = z.array(CatalogToolkit);
export type CatalogToolkit = z.infer<typeof CatalogToolkit>;

/** POST /tools/:id/enable and DELETE /tools/:id: the tool, and whether it is enabled now. */
export const ToolEnabled = z.object({ tool: ToolSlug, enabled: z.boolean() });

/** POST /tools/:id/connect: the link that connects the tool, from Composio. */
export const ToolLink = z.object({ url: z.string().min(1) });
