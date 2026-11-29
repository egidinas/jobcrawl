# Releasing

Versions are tags `vX.Y.Z` on `main`, with a GitHub release per tag. Until 1.0 the package stays `"private": true` and nothing goes to npm.
At `v1.*` the `release` workflow (`.github/workflows/release.yml`) publishes `@egidinas/jobcrawl` to npm with provenance.

## Tag-time checklist

1. `main` is green on CI and the full suite passed on the NUC (`npm test`).
2. Every doc matches the code: each flag of `jobcrawl help` is in its doc, each routing key in the README table; SECURITY.md reviewed.
3. The criteria for the tag in `docs/ROADMAP.md` are met; the reference deployment runs from the tag's commit.
4. CHANGELOG has the entry for the version, with migration notes at 1.0.
5. Bump `version` in `package.json`. For 1.0 also remove `"private": true` (the release workflow refuses to publish while it is set).
6. `npm pack --dry-run`: no `tests/`, `bench/`, fixtures, logs or scratch files; about 0.7 MB packed (compare with the previous tag).
7. Clean-machine check: `npm pack`, then in an empty folder `npm i <tarball>` and `npx jobcrawl doctor` on Node 22.5 or newer.
8. Once, before the first 1.0: add the repository secret `NPM_TOKEN` (npm automation token for the `@egidinas` scope; the scope must exist and allow public packages).
9. Commit the bump, tag (`git tag v1.0.0`), push the commit and then the tag. The workflow checks that the tag equals the `package.json` version.
10. Watch the run, then `npm view @egidinas/jobcrawl` and verify the provenance badge. Announce.

## Rollback

`npm deprecate @egidinas/jobcrawl@<v> "<reason>"` (unpublish only within 72 h and only if nobody depends on it); publish a fixed patch.
