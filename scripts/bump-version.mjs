#!/usr/bin/env node
/**
 * Bump the version in package.json, package-lock.json, and src/version.ts together.
 * Usage: node scripts/bump-version.mjs 0.3.0
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const version = process.argv[2];

if (!version || !SEMVER_RE.test(version)) {
  process.stderr.write("Usage: node scripts/bump-version.mjs <version>  (e.g. 0.3.0 or 0.3.0-rc.1)\n");
  process.exit(2);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const versionFile = join(root, "src", "version.ts");

execFileSync("npm", ["version", version, "--no-git-tag-version", "--allow-same-version"], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
});

const text = readFileSync(versionFile, "utf8");
const updated = text.replace(/(export\s+const\s+VERSION\s*=\s*")[^"]+(")/, `$1${version}$2`);
if (updated === text && !text.includes(`"${version}"`)) {
  process.stderr.write(`Could not find VERSION constant in ${versionFile}\n`);
  process.exit(1);
}
writeFileSync(versionFile, updated, "utf8");

process.stdout.write(`Updated src/version.ts -> ${version}\n\n`);
process.stdout.write(
  `Next steps:\n`
  + `  1. Update CHANGELOG.md\n`
  + `  2. git add package.json package-lock.json src/version.ts CHANGELOG.md\n`
  + `  3. git commit -m "chore(release): v${version}"\n`
  + `  4. git tag -a v${version} -m "v${version}"\n`
  + `  5. git push origin main v${version}\n`,
);
