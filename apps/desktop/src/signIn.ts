// The GitHub sign-in's checks that need no window (views/Repositories.tsx), kept here so they are tested.

/** GitHub's public site, where a sign-in goes when no Enterprise Server is named. */
export const GITHUB_SITE = "https://github.com";

/** Whether the page the code is typed at is GitHub's own: https, on the GitHub the sign-in is for (github.com, or the Enterprise Server named). */
export function signInPageOk(verificationUri: string, baseUrl: string | undefined): boolean {
  try {
    const expected = new URL(baseUrl || GITHUB_SITE).host;
    const page = new URL(verificationUri);
    return page.protocol === "https:" && page.host === expected;
  } catch {
    return false;
  }
}
