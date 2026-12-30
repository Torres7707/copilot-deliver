# Releasing `copilot-deliver`

This document covers the two outward-facing release surfaces:

1. **npm** — publishing the CLI package with provenance.
2. **awesome-copilot** — submitting the Copilot plugin in `plugins/copilot-deliver/` as an external plugin.

---

## 1. One-time setup: npm token

`.github/workflows/release.yml` publishes with `npm publish --provenance --access public` and reads the token from the `NPM_TOKEN` Actions secret.

### 1.1 Create a Granular Access Token on npmjs.com

1. Sign in to <https://www.npmjs.com> with the account that owns the `copilot-deliver` package.
2. Open the account menu (top-right avatar) → **Access Tokens**.
3. Click **Generate New Token** → **Granular Access Token**.
4. Fill the form:
   - **Token name**: `copilot-deliver-release` (any name you will recognise later).
   - **Expiration**: pick a value your team can rotate. 90 days is a reasonable default; note the date — an expired token fails the release job with a `401`.
   - **Packages and scopes** → **Permissions**: select **Read and write**.
   - **Select packages**: choose **Only select packages and scopes**, then add `copilot-deliver`.
   - **Organizations**: no organization access is needed.
5. Under **Security** / **Two-factor authentication**, set **Bypass two-factor authentication for automation** to **enabled**. CI cannot answer an interactive 2FA prompt, so a token without this bypass will fail to publish.
6. Click **Generate token**, then **copy the token immediately** — npm shows it only once. It starts with `npm_`.

If the package does not exist on npm yet, the first publish needs the token to have write access to a package you are allowed to create; a Granular token scoped to `copilot-deliver` works once the package name is reserved, otherwise publish once locally with a Classic Automation token to claim the name, then switch to the Granular token.

### 1.2 Store the token in GitHub Actions secrets

1. Open <https://github.com/Torres7707/copilot-deliver>.
2. Go to **Settings** → **Secrets and variables** → **Actions**.
3. On the **Secrets** tab click **New repository secret**.
4. **Name**: `NPM_TOKEN` (exact spelling — the workflow reads `${{ secrets.NPM_TOKEN }}`).
5. **Secret**: paste the `npm_...` token.
6. Click **Add secret**.

The secret is write-only: GitHub never displays it again, and it is masked in workflow logs. If you ever leak it, revoke it on npmjs.com and generate a new one.

### 1.3 Verify the workflow can publish

The workflow job needs `id-token: write` (already declared in `release.yml`) for `--provenance`. No further GitHub-side configuration is required for token-based publishing.

---

## 2. Every release: step by step

1. **Merge the release PR into `main`.** Nothing is published from a feature branch.
2. **Confirm `main` CI is green.** Open the **Actions** tab → **CI** workflow, and check that the latest `main` run shows all steps passing (`Typecheck`, `Lint`, `Test`, `Build`, `CLI smoke check`). Do not tag a red `main`.
3. **Confirm the versions agree.** `package.json` `version` and `plugins/copilot-deliver/plugin.json` `version` must be identical, and `plugins/copilot-deliver/` must be regenerated:

   ```bash
   pnpm install --frozen-lockfile
   pnpm build && node scripts/build-plugin.mjs --check   # must print "is up to date"
   ```

   `pnpm test` includes `tests/init/plugin-package.test.ts`, which fails if the committed plugin files drift from the generator or if the two versions disagree.
4. **Create the GitHub Release.** Go to **Releases** → **Draft a new release**:
   - **Choose a tag**: `vX.Y.Z` — the leading `v` is required by the workflow, and `X.Y.Z` must equal `package.json` `version` (e.g. tag `v0.1.1` for version `0.1.1`).
   - **Target**: `main`.
   - **Release title**: `vX.Y.Z`.
   - Describe the changes in the notes.
   - Click **Publish release**.
5. **Actions publishes to npm automatically.** The `Release` workflow triggers on `release: [published]`, re-runs the full gate (`typecheck`, `lint`, `test`, `build`), verifies the tag matches the version, inspects the tarball, then runs `npm publish --provenance --access public`.
6. **Verify the publish.**

   ```bash
   npm view copilot-deliver
   npm view copilot-deliver version dist.tarball
   ```

   The npm package page shows a **provenance** badge (green check with "Provenance" / "Built and signed on GitHub Actions"). Provenance can only be issued for packages published from a **public** repository through GitHub Actions with OIDC — which is exactly what this workflow does.

### Re-running a failed release

If the workflow failed before the publish step (for example a version mismatch), fix the cause and re-run it from the **Actions** tab → **Release** → **Run workflow**, passing the tag in the `tag` input. Do not create a second Release for the same tag.

If the workflow failed *after* publishing, the version already exists on npm; npm refuses to overwrite it. Bump the version and cut a new tag instead.

---

## 3. Optional advanced path: npm Trusted Publishing (OIDC, no token)

npm supports **Trusted Publishing**, where GitHub Actions authenticates with OIDC and no `NPM_TOKEN` is stored at all. It is optional — the current workflow works with a token — but it removes the token-rotation burden.

To adopt it later:

1. On npmjs.com open the `copilot-deliver` package → **Settings** → **Trusted Publisher** → **GitHub Actions**.
2. Enter owner `Torres7707`, repository `copilot-deliver`, and workflow filename `release.yml`.
3. Remove the `NODE_AUTH_TOKEN` env from the `Publish to npm` step and keep `id-token: write`; npm then authenticates from the OIDC token alone.

Keep the `NPM_TOKEN` secret until a Trusted Publishing release has succeeded end to end.

---

## 4. Submitting the plugin to awesome-copilot

See [AWESOME_COPILOT_SUBMISSION.md](./AWESOME_COPILOT_SUBMISSION.md) for the full submission procedure, form fields, and the validation gates the submission must pass. Submit **after** the npm publish has succeeded and the `vX.Y.Z` GitHub Release exists.
