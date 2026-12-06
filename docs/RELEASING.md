# Releasing

Releases are built and published by the [Release workflow](../.github/workflows/release.yml), which starts when a version tag is pushed.

## Publishing a release

Every release is cut with a single command:

```bash
npm run release -- --message "fix: handle missing java runtime"
npm run release -- --message "feat: add server status badge" --minor
npm run release -- --message "feat!: change settings format" --major
```

The script in `scripts/release.js` stops if the branch is behind its upstream or the tag already exists. Otherwise it:

1. commits all pending changes with the given [Conventional Commits](https://www.conventionalcommits.org/) message,
2. bumps `version` in `package.json` and `package-lock.json` in the same commit (patch by default, `--minor` or `--major` otherwise),
3. tags the commit as `v<version>` and pushes the branch and the tag in one atomic push.

Use `--dry-run` to print the plan without changing anything. A release can also be cut by hand: set the version, commit, and push a matching tag.

The tag starts the Release workflow. It first checks that the tag equals `v<version>` from `package.json`. Then it builds the installers for Windows, macOS and Linux in parallel. If any build fails, nothing is published and the failed jobs can be re-run from the Actions tab. When all builds pass, the Windows installer is signed (see [Windows code signing](#windows-code-signing)) and two independent jobs publish the result:

- **GitHub release.** The installers are attached to a release with generated notes. A version with a prerelease suffix, for example `1.3.0-canary.1`, is marked as a pre-release.
- **Cloudflare R2.** The installers and the update manifests are uploaded to the `launcher/` folder of the bucket. The manifests go last, so a client never sees an update whose files are not there yet. Afterwards the installers and block maps of earlier versions in the same channel are deleted, except for the newest `X.Y.0` release, which the website links to. The bucket therefore holds the current release of each channel plus that one.
- **Cloud.ru mirror.** The same files are uploaded to the `launcher/` folder of an Evolution Object Storage bucket. The job is skipped with a warning while its secrets are not set.

If a run fails because of a GitHub outage (a runner that was never assigned, a failed checkout, an interrupted artifact transfer or an API error), the [Auto rerun workflow](../.github/workflows/auto-rerun.yml) restarts only the failed jobs after a short pause. It gives up after three attempts in total and ignores real failures such as a broken build, so a genuine bug is never retried in a loop. Network heavy steps (`npm ci` and the GitHub release upload) also retry on their own.

Every push to a branch also runs the [Build workflow](../.github/workflows/build.yml), which builds the installers without publishing them. Starting it by hand attaches the installers to the run as artifacts, which is useful for testing before releasing.

## Auto-update

The launcher uses [electron-updater](https://www.electron.build/auto-update) with the generic provider. It reads the update manifest from the address in `publish.url` in `electron-builder.yml`. That address is baked into every build, so it has to match the public address of the `launcher/` folder.

The channel follows the prerelease suffix of the version. The launcher offers three channels in its settings:

| Version | Manifest files | Channel |
| --- | --- | --- |
| `1.2.3` | `latest.yml`, `latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml` | stable |
| `1.3.0-canary.1` | `canary.yml`, `canary-mac.yml`, `canary-linux.yml`, `canary-linux-arm64.yml` | canary |
| `1.3.0-nightly.5` | `nightly.yml`, `nightly-mac.yml`, `nightly-linux.yml`, `nightly-linux-arm64.yml` | nightly |

Only the current release of each channel and the newest `X.Y.0` release are kept in the bucket, so every update downloads the full installer.

## Setup

The Release workflow needs these repository secrets:

| Secret | Meaning |
| --- | --- |
| `R2_ACCOUNT_ID` | Cloudflare account ID |
| `R2_ACCESS_KEY_ID` | Access key of an R2 API token with write access to the bucket |
| `R2_SECRET_ACCESS_KEY` | Secret key of the same token |
| `R2_BUCKET` | Bucket name |
| `CLOUDRU_ACCESS_KEY_ID` | Access key of a Cloud.ru S3 key with write access to the mirror bucket (optional) |
| `CLOUDRU_SECRET_ACCESS_KEY` | Secret key of the same key (optional) |
| `CLOUDRU_BUCKET` | Mirror bucket name (optional) |

The optional repository variable `CLOUDRU_REGION` overrides the default region `ru-central-1` of the Cloud.ru S3 endpoint.

The bucket is shared with the BuildTage distribution repository. Its publish step runs `aws s3 sync --delete` on the bucket root, so it has to skip the launcher folder. Otherwise the next distribution publish removes the launcher files:

```bash
aws s3 sync site "s3://${R2_BUCKET}" --delete --exclude "distribution.json" --exclude "launcher/*"
```

## Mirror

The launcher requests the distribution index from the primary CDN first. If that request fails or takes longer than ten seconds, it tries each address in `CDN_MIRROR_URLS` in order and keeps the first one that answers for five minutes. Downloads and launcher updates then use the same origin.

Before the game starts, the launcher also points `download-mirror` in `config/mcef/mcef.properties` at the selected origin, so the Chromium runtime that MCEF downloads comes from the same mirror as the rest of the files. The mirror therefore has to contain the `java-cef-builds/` folder of the distribution.

A mirror has to be a full copy of the bucket with identical object paths, because the launcher only replaces the host name of every URL. For the Cloud.ru bucket this means the bucket needs a domain name, which makes its objects available at `https://<domain>.s3.cloud.ru/<key>`, and a policy that allows public `s3:GetObject`.

## Windows code signing

The Windows installer is signed with [SignPath](https://signpath.io) through the free [SignPath Foundation](https://signpath.org) open source program. The `Sign Windows installer` job uploads the unsigned installer, waits for SignPath to sign it, then recalculates the checksum, size and block map of the installer in `latest.yml` and `*.blockmap`. Without this step auto-update would reject the signed file. The job fails if the returned installer has no signature, so an unsigned file is never published by accident while signing is enabled.

The job is skipped when SignPath is not configured, and the installer is then published unsigned. To enable signing:

1. Apply at [signpath.org](https://signpath.org/apply) and link the GitHub repository. The signing policy is described in [CODE_SIGNING.md](../CODE_SIGNING.md).
2. In SignPath, add the GitHub.com trusted build system, create a project and a `release-signing` policy, and paste [`.signpath/artifact-configuration.xml`](../.signpath/artifact-configuration.xml) as the artifact configuration.
3. In the repository settings add the secret `SIGNPATH_API_TOKEN` and the variable `SIGNPATH_ORGANIZATION_ID`. The variables `SIGNPATH_PROJECT_SLUG` (default `buildtage-launcher`) and `SIGNPATH_POLICY_SLUG` (default `release-signing`) are optional.

Every signing request of the Foundation program is approved by hand in the SignPath portal. The job waits up to an hour for the decision.

A signature removes the "unknown publisher" state, but Microsoft SmartScreen and Chrome download protection still build reputation per certificate and per file, so a brand new release can show a notice for a short time.

## Known limits

- The Windows installer is only signed while SignPath is configured. The application files inside the installer are not signed separately.
- The macOS build only has a `dmg` target, and Squirrel.Mac needs a signed app and a zip, so macOS does not update itself. The launcher links to the GitHub release page there.