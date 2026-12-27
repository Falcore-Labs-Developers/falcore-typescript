# Releasing `falcore` (TypeScript / npm)

This package follows [Semantic Versioning](https://semver.org/). The version must match in `package.json`, `package-lock.json`, and `src/version.ts` — use `scripts/bump-version.mjs` to update them together. CI enforces that all three and the git tag match.

## One-time setup: npm Publishing

You can use either **npm Trusted Publishing (OIDC)** (recommended, no stored tokens) or a granular access token:

### Option A: Trusted Publishing (recommended)
1. Publish the initial version once (or create the package on npm), then open `https://www.npmjs.com/package/falcore/access` -> **Trusted Publisher** -> **GitHub Actions**.
2. Configure:
   - **Organization or user**: `Falcore-Labs-Developers`
   - **Repository**: `falcore-typescript`
   - **Workflow filename**: `publish.yml`
   - **Environment name**: `npm`
3. On GitHub (`Settings -> Environments`), create an environment named `npm`.

### Option B: Granular Access Token
1. Create a granular access token on npmjs.com with Read and Write access to `falcore` (with bypass 2FA for automation if enabled).
2. Add it as secret `NPM_TOKEN` in the `npm` GitHub Environment.

## Release steps

1. Ensure `main` is green and up to date:
   ```bash
   git checkout main && git pull
   ```
2. Bump the version (updates `package.json`, `package-lock.json`, and `src/version.ts`):
   ```bash
   node scripts/bump-version.mjs 0.3.0
   ```
3. Move entries in `CHANGELOG.md` from `## Unreleased` under `## 0.3.0`.
4. Commit, tag, and push:
   ```bash
   git add package.json package-lock.json src/version.ts CHANGELOG.md
   git commit -m "chore(release): v0.3.0"
   git tag -a v0.3.0 -m "v0.3.0"
   git push origin main v0.3.0
   ```
5. GitHub Actions (`publish.yml`) will:
   - verify the git tag matches both `package.json` and `src/version.ts`,
   - run `npm run check` (typecheck, lint, test with coverage, build),
   - verify `dist/cli.js --version` and pack tarball,
   - publish publicly to npm with provenance (`--provenance --access public`),
   - create a GitHub Release with the `.tgz` tarball and generated release notes.

Once published, users install with:

```bash
npm install falcore      # library
npm install -g falcore   # CLI binary
```

## Dry run

Run **Actions -> Publish to npm -> Run workflow** with `dry_run` checked.
