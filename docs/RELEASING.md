# Releasing

Versions are tags `vX.Y.Z` on `main`, with a GitHub release per tag. The package is distributed as a tarball attached to that release, not
through the npm registry: the `release` workflow (`.github/workflows/release.yml`) tests, packs, installs the packed tarball in an empty folder,
runs `jobcrawl doctor`, and uploads `egidinas-jobcrawl-X.Y.Z.tgz` with its `.sha256`. It needs no secret. `package.json` keeps
`"private": true`, so an accidental `npm publish` is refused.

Install a release:

```sh
npm install https://github.com/egidinas/jobcrawl/releases/download/v1.0.0/egidinas-jobcrawl-1.0.0.tgz
npx jobcrawl doctor
```

Or straight from the tag (builds from git): `npm install github:egidinas/jobcrawl#v1.0.0`.

## Tag-time checklist

1. `main` is green on CI and the full suite passed on the NUC (`npm test`).
2. Every doc matches the code: each flag of `jobcrawl help` is in its doc, each routing key in the README table; SECURITY.md reviewed.
3. The criteria for the tag in `docs/ROADMAP.md` are met; the reference deployment runs from the tag's commit.
4. CHANGELOG has the entry for the version, with migration notes at 1.0.
5. Bump `version` in `package.json` (keep `"private": true`).
6. `npm pack --dry-run`: no `tests/`, `bench/`, fixtures, logs or scratch files; about 0.7 MB packed (compare with the previous tag).
7. Clean-machine check: `npm pack`, then in an empty folder `npm i <tarball>` and `npx jobcrawl doctor` on Node 22.5 or newer (the workflow repeats it).
8. Commit the bump, tag (`git tag v1.0.0`), push the commit and then the tag. The workflow checks that the tag equals the `package.json` version.
9. Watch the run; check that the release has the `.tgz` and `.sha256` assets and that the install line above works. Announce.

## Rollback

Edit the release notes with the reason (or mark it a pre-release) and tag a fixed patch. Never delete or replace the asset of a published tag:
users pin the tarball URL and its SHA-256.
