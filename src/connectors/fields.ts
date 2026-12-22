// The fields each git connector's form asks for, in order (GET /connectors). Host-free: the Worker imports this file, so it holds plain data.
// A secret field is typed hidden; none of these is.

export interface ConnectorField {
  name: string;
  label: string;
  secret: boolean;
}

export const GITHUB_FIELDS: ConnectorField[] = [
  { name: "base_url", label: "GitHub Enterprise Server URL (default https://github.com)", secret: false },
];
export const GITLAB_FIELDS: ConnectorField[] = [
  { name: "base_url", label: "GitLab base URL (default https://gitlab.com)", secret: false },
];
export const BITBUCKET_FIELDS: ConnectorField[] = [
  { name: "base_url", label: "Bitbucket Data Center URL (default https://bitbucket.org)", secret: false },
  { name: "username", label: "Username the token belongs to (Data Center; default x-token-auth)", secret: false },
];

/** The fields of each git connector, by its name (the connector names are the ones in src/connectors/git/registry.ts). */
export const CONNECTOR_FIELDS: Record<string, ConnectorField[]> = {
  github: GITHUB_FIELDS,
  gitlab: GITLAB_FIELDS,
  bitbucket: BITBUCKET_FIELDS,
};
