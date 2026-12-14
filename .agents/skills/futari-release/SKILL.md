---
name: futari-release
description: >-
  End-to-end release procedure for Futari: version sync across manifests and
  changelog, full CI verification suite, dependency freshness check, and local
  container verification. Use when preparing a version bump, release, or pre-push
  verification pass.
---

# Futari Release Checklist

## 1. Version & Changelog Sync

Once a version has been pushed to `origin`, start a new running changelog entry and bump the version as soon as the next batch of changes begins (keep appending to that running entry until pushed). Keep version numbers identical across:
1. `package.json` and `package-lock.json` (`"version"`)
2. `apps/web/package.json` and `apps/web/package-lock.json` (`"version"`)
3. `apps/web/src/data/changelog.ts` (`APP_VERSION` + newest `CHANGELOG_RELEASES` entry)

Remember changelog popup semantics (`shouldAutoShowChangelog`):
- Use `major` only for headline releases that should trigger the one-time "What's New" popup for returning users.
- Put routine improvements under `minor` and fixes under `bugfixes`.

## 2. Dependency Freshness Check

Run `npm run check:updates` (non-blocking) to see if locked npm or Cargo dependencies have newer versions available before tagging a release. When updating dependencies, regenerate lockfiles (`package-lock.json`, `Cargo.lock`) and re-run the full verification suite.

## 3. Full Verification Suite

Run all checks via rootless Podman (`futari-dev-containers`):
- `cargo fmt --all -- --check`
- `cargo clippy --workspace --all-targets --locked -- -D warnings`
- `cargo test --release --locked`
- WASM rebuild (`apps/web/src/wasm`)
- `npm run test:diff`
- `npm run validate:i18n`
- `npm run test:web`
- `npm run test:server`
- `npm run lint:js`
- `npm run format:check:js`
- `ruff check scripts && ruff format --check scripts`
- `npm --prefix apps/web run build`

## 4. Container & Clean-Tree Check

1. Verify `git status` has no stray untracked files, caches, or `nobody:nobody` artifacts.
2. Rebuild and smoke-test the container: `podman compose up -d --build` and verify `GET /api/health` returns `200`.
3. Stage explicit file paths (never blind `git add -A`) before committing/pushing upon user confirmation.
