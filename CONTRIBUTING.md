# Contributing to falcore-typescript

## Local setup

```bash
npm ci
```

## Checks

```bash
npm run check
node dist/cli.js --version
npm pack --dry-run
```

## Pull requests

- Keep API behavior aligned with `docs/standards.md` and `docs/api/openapi.v1.json`.
- Note: `src/cli.ts` writes to `process.stdout`/`process.stderr` directly to comply with ESLint's `no-console` rule.
- Update `CHANGELOG.md` under `## Unreleased` for user-facing changes.
