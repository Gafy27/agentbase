# Workflow drafts

These two workflows belong in `.github/workflows/`. They are here because the token that pushed this branch has no
`workflow` scope, and GitHub refuses a push that adds files under `.github/workflows/` without it. Move them with a
token that has the scope:

    git mv .github/workflow-drafts/desktop-installers.yml .github/workflow-drafts/package.yml .github/workflows/
    git rm .github/workflow-drafts/README.md

- `desktop-installers.yml`: builds the desktop installers on Linux, macOS (Apple Silicon and Intel) and Windows and keeps
  them as artifacts. Runs by hand and on pull requests that touch the app. Publishes nothing.
- `package.yml`: on Linux, macOS and Windows, installs the package (which builds it), packs it, installs the tarball in an
  empty project and imports it.
