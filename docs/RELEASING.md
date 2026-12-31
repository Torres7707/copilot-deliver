# Releasing `copilot-deliver`

This document covers the two outward-facing release surfaces:

1. **npm** — publishing the CLI package with npm **trusted publishing** (OIDC, no long-lived token).
2. **awesome-copilot** — submitting the Copilot plugin in `plugins/copilot-deliver/` as an external plugin.

---

## Versioning and Changelog Policy

### Single source of truth for the version

`package.json` `version` is the single source of truth for the project version. `src/cli/index.ts`
reads it dynamically at runtime (via `readFileSync(new URL('../../package.json', import.meta.url))`)
instead of hardcoding a version string, so `copilot-deliver --version` can never drift from
`package.json`. `plugins/copilot-deliver/plugin.json` is kept in sync via
`node scripts/build-plugin.mjs` (run it after every version change and commit the regenerated
plugin files). The current `package.json` version is the pre-release `0.1.2`, which has not yet
been published to npm, tagged, or turned into a GitHub Release.

### Regular PRs merged into `main`

* Only append entries under `## [Unreleased]` in `CHANGELOG.md`, following
  [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/) categories (`Added`, `Changed`,
  `Fixed`, `Notes`) and naming the PR number.
* Never edit an already-released version section (`## [X.Y.Z] - YYYY-MM-DD`).
* Do not bump `package.json` `version`, tag, or publish from a regular feature PR.

### Formal release workflow

1. Bump `package.json` `version` and run `pnpm build && node scripts/build-plugin.mjs` so
   `plugins/copilot-deliver/plugin.json` matches the new version.
2. Promote `## [Unreleased]` in `CHANGELOG.md` to `## [X.Y.Z] - YYYY-MM-DD`, opening a fresh empty
   `## [Unreleased]` section above it.
3. Merge the release PR into `main` and verify `main` CI is green.
4. Tag `vX.Y.Z` and publish the GitHub Release, which triggers the release workflow.

---

## 1. One-time setup: npm trusted publishing (OIDC, no token)

`.github/workflows/release.yml` publishes with `npm publish --access public` and authenticates through
**npm trusted publishing**: GitHub hands the job a short-lived OIDC identity token, npm checks that the
token comes from the authorized repository and workflow, and the publish proceeds. **No `NPM_TOKEN`
secret is stored in this repository and none is needed.**

npm's own requirements (see <https://docs.npmjs.com/trusted-publishers>):

| Requirement | Value |
| --- | --- |
| npm CLI | **11.5.1** or later (the workflow upgrades the bundled CLI before publishing) |
| Node | **22.14.0** or later |
| Workflow file | must exist in `.github/workflows/` |
| Publishing access | `id-token: write` (already declared in `release.yml`) |
| Package repository | `package.json` `repository.url` must point to `git+https://github.com/Torres7707/copilot-deliver.git` (npm strips the `git+` prefix and trailing `.git` suffix before comparing it case-sensitively against `https://github.com/Torres7707/copilot-deliver` for automatic provenance) |

The release workflow enforces these two versions itself: it upgrades the npm CLI and then runs
`node dist/release/check-trusted-publishing.js`, which fails the job with an explicit message when Node
or the npm CLI is too old — so a release never reaches `npm publish` with a runtime npm does not
support. A prerelease build (`22.14.0-rc.1`) does not satisfy the requirement either.

Provenance attestations are attached automatically by npm for a trusted publish from a public
repository publishing a public package — the `--provenance` flag is not needed.

### 1.1 Configure the trusted publisher

npm keeps the trusted publisher in the **package settings** on npmjs.com, so this step needs a package
that already exists on the registry. For the very first release see [1.2](#12-first-release-bootstrap-when-the-package-does-not-exist-yet).

On npmjs.com open the `copilot-deliver` package → **Settings** → **Trusted Publisher** → **GitHub Actions**:

| Field | Value |
| --- | --- |
| Organization or user | `Torres7707` |
| Repository | `copilot-deliver` |
| Workflow filename | `release.yml` (the file name only, not the path) |
| Environment name | leave empty — the release workflow declares no `environment:` |
| Allowed actions | allow `npm publish` (`npm stage publish` is always allowed) |

CLI equivalent (npm CLI 11.5.1 or later):

```bash
npm trust github copilot-deliver \
  --repo Torres7707/copilot-deliver \
  --file release.yml \
  --allow-publish
```

Two npm behaviours to keep in mind:

* **npm does not validate the configuration when you save it.** A typo in the repository or workflow
  name only surfaces when a publish is attempted — double-check the three fields.
* **A newly created trusted publisher expires if no successful publish happens within 2 days.** Configure
  it right before the release, not days in advance. If it expired, delete it, create a new one and
  publish within 2 days again.

### 1.2 First-release bootstrap (when the package does not exist yet)

npm cannot attach a trusted publisher to a package that does not exist yet — the setting lives in the
package settings — and this repository stores no long-lived token. The token-free route for the *first*
version is npm's **staged publishing** flow (npm CLI **11.15.0** or later, Node **22.14.0** or later,
2FA enabled on the npm account, see <https://docs.npmjs.com/staged-publishing>):

1. From a machine with npm installed, sign in and check what would be published:

   ```bash
   npm login
   npm whoami
   npm pack --dry-run
   ```

2. Set the version in `package.json` to `0.0.0` — a version number you will never release — and stage
   it:

   ```bash
   npm stage publish --access public
   ```

   If `publishConfig.provenance` is enabled in `package.json`, add `--provenance=false`: provenance can
   only be created in a supported CI environment, not on a laptop. npm publishes a placeholder version
   `0.0.0-stage`; the package now exists on the registry, but the staged contents stay private.

3. **Do not approve the staged version** — approving publishes it.

4. Now that the package exists, configure the trusted publisher as in [1.1](#11-configure-the-trusted-publisher).

5. Publish the real release normally ([section 2](#2-every-release-step-by-step)): set the version, tag
   `vX.Y.Z`, publish the GitHub Release — the workflow publishes through OIDC without any token.

6. Throw the placeholder away:

   ```bash
   npm stage list copilot-deliver
   npm stage reject <stage-id>
   ```

### 1.3 After the first release

Once a trusted publisher has published successfully, npm recommends locking the package down:

* On npmjs.com: the package → **Settings** → **Publishing access** → **Require two-factor
  authentication and disallow tokens**. Trusted publishers keep working; only token authentication is
  affected.
* Revoke any automation tokens that are no longer needed.

---

## 2. Every release: step by step

1. **Merge the release PR into `main`.** Nothing is published from a feature branch.
2. **Confirm `main` CI is green.** Open the **Actions** tab → **CI** workflow, and check that the latest
   `main` run shows all steps passing (`Typecheck`, `Lint`, `Test`, `Build`, `CLI smoke check`). Do not tag
   a red `main`.
3. **Confirm the versions agree.** `package.json` `version` and `plugins/copilot-deliver/plugin.json`
   `version` must be identical, and `plugins/copilot-deliver/` must be regenerated:

   ```bash
   pnpm install --frozen-lockfile
   pnpm build && node scripts/build-plugin.mjs --check   # must print "is up to date"
   ```

   `pnpm test` includes `tests/init/plugin-package.test.ts`, which fails if the committed plugin files
   drift from the generator or if the two versions disagree.
4. **Create the GitHub Release.** Go to **Releases** → **Draft a new release**:
   - **Choose a tag**: `vX.Y.Z` — the leading `v` is required by the workflow, and `X.Y.Z` must equal
     `package.json` `version` (e.g. tag `v0.1.2` for version `0.1.2`).
   - **Target**: `main`.
   - **Release title**: `vX.Y.Z`.
   - Describe the changes in the notes.
   - Click **Publish release**.
5. **Actions publishes to npm automatically.** The `Release` workflow triggers on `release: [published]`,
   re-runs the full gate (`typecheck`, `lint`, `test`, `build`), verifies the tag matches the version,
   inspects the tarball, then publishes with `npm publish --access public`. The job authenticates
   through the workflow's OIDC identity token — there is no token to leak, rotate or revoke.
6. **Verify the publish.**

   ```bash
   npm view copilot-deliver
   npm view copilot-deliver version dist.tarball
   ```

   The npm package page shows a **provenance** badge (green check with "Provenance" / "Built and signed
   on GitHub Actions"). npm attaches the attestation automatically for a trusted publish from a public
   repository.

### Re-running a failed release

If the workflow failed before the publish step (for example a version mismatch), fix the cause and re-run
it from the **Actions** tab → **Release** → **Run workflow**, passing the tag in the `tag` input. Do not
create a second Release for the same tag.

If the workflow failed *after* publishing, the version already exists on npm; npm refuses to overwrite
it. Bump the version and cut a new tag instead.

If the publish failed with an authentication error, the trusted publisher configuration is the first
thing to check: it must list `Torres7707` / `copilot-deliver` / `release.yml`, it must have been created
less than 2 days ago, and the `npm publish` action must be allowed for it.

---

## 3. Submitting the plugin to awesome-copilot

See [AWESOME_COPILOT_SUBMISSION.md](./AWESOME_COPILOT_SUBMISSION.md) for the full submission procedure, form fields, and the validation gates the submission must pass. Submit **after** the npm publish has succeeded and the `vX.Y.Z` GitHub Release exists.
