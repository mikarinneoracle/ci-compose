# CI Compose 2.0.2 security and release evidence

Release status: **published to Docker Hub and verified from the registry**. No OCI deployment was changed.

The app, controller and four gallery sidecars use release version `2.0.2`. All five `2.0.2` multi-platform tags exist in Docker Hub. Historical `0.1.1` and `0.1.1-arm` tags are preserved.

## Image CVE comparison

Scanned using Trivy v0.76.2 and database updated 2026-12-01T01:08:25.669255631Z. Counts are package/advisory matches, not unique CVEs. Both architectures were scanned separately.

| Sidecar | Architecture | Before critical | Before high | After total |
| --- | --- | ---: | ---: | ---: |
| os | amd64 | 5 | 63 | 0 |
| os | arm64 | 5 | 64 | 0 |
| log | amd64 | 5 | 63 | 0 |
| log | arm64 | 5 | 64 | 0 |
| vault | amd64 | 5 | 63 | 0 |
| vault | arm64 | 5 | 64 | 0 |
| adbwallet | amd64 | 5 | 67 | 0 |
| adbwallet | arm64 | 5 | 67 | 0 |
| autoscaler | amd64 | 0 | 13 | 0 |
| autoscaler | arm64 | 0 | 13 | 0 |

All ten built images had **zero known OS/npm vulnerabilities** at scan time. This does not establish absence of unknown vulnerabilities or OCI application acceptance.

## Changes

- Pinned Node 22.23.5 base index and refreshed Alpine runtime packages (3.24.4 at build time).
- Build-stage-only npm; runtime images omit npm/yarn/corepack and their unused dependency trees.
- OCI SDK 2.148.0 with committed lockfiles and `npm ci --omit=dev --ignore-scripts`.
- AdbWallet adm-zip 0.6.1; preserved published cross-region database endpoint selection.
- Explicit Docker COPY/ignore allowlists exclude local credentials, runtime data and development node_modules. Own-credential Dockerfile examples use mode 0600.
- Existing saved image references are preserved. Updating an existing CI/group to new image references requires reviewed Edit → Save.

## Verification

- Application regression suite: 240 passed on Node 22.23.5.
- Image contracts: passed for all five images on amd64 and arm64 with container networking disabled. Synthetic checks cover object writes, secret-file writes without logging contents, log payloads, wallet extraction and ADB region selection, and controller module loading.
- LogWriter/controller rotation integration passed with networking disabled.
- Both Codex skill entry points passed the skill validator.
- Root/controller/sidecar npm audits were clean after dependency updates; image scans include runtime package contents.
- New Gateway/LB lifecycle behavior has local regression coverage; no live OCI Gateway Create/Edit/Stop/Restart/Delete acceptance was executed.

## Sources and release procedure

The application/controller source is in this repository. Gallery build sources are in the sibling `ci-stack-mgr` checkout (`../stack-manager/ci-sidecar-{os,log,vault,adbwallet}`). That local checkout includes lockfiles, allowlists and the recovered AdbWallet region fix. No existing OCI configuration or runtime data was copied into the release. Publication of the separate gallery source repository is handled independently; the runtime artifacts below have been verified.

Preview release targets with `./scripts/publish-sidecars.sh 2.0.2`. Version `2.0.2` is already published; do not overwrite it. For a future approved release, pass a new unused version plus `--publish` and select your Docker builder context. `SIDECAR_SOURCE_ROOT` can select another checkout. The script refuses existing release tags, preserves old and latest tags, and publishes amd64+arm64 manifests. Verify the resulting registry digests and repeat remote scans before calling the release published.

[Node.js security release](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases/), [Trivy releases](https://github.com/aquasecurity/trivy/releases/), [adm-zip advisories](https://github.com/cthackers/adm-zip/security/advisories).

The machine's system Node binary was not replaced. Select the patched runtime from `.nvmrc` before starting CI Compose.

## Verified Docker Hub manifests

| Image | Multi-platform index digest | AMD64 CVEs | ARM64 CVEs |
| --- | --- | ---: | ---: |
| `mikarinneoracle/ci-sidecar-os:2.0.2` | `sha256:8a50f77eaa16efc91bc53460ece6c004df8bfbabde8c488fbe2721fecbe34f21` | 0 | 0 |
| `mikarinneoracle/ci-sidecar-log:2.0.2` | `sha256:ada8fdd48a0926219c1eb78dd61b70cef92e0ad81864e6f55f987f937d896804` | 0 | 0 |
| `mikarinneoracle/ci-sidecar-vault:2.0.2` | `sha256:f356a07d61685959b56210225cf75c1265449342f355e991c6b44fe00f8ff890` | 0 | 0 |
| `mikarinneoracle/ci-sidecar-adbwallet:2.0.2` | `sha256:5ab31959e3ea0ef9463c172746ab9836b95ac9e637b050f2aaa1f0c893458f37` | 0 | 0 |
| `mikarinneoracle/ci-sidecar-autoscaler:2.0.2` | `sha256:1be7b4c88001ff2e607919904cb230f53324a92285182076d11c2a12d349c395` | 0 | 0 |

The previous CI Compose remote main is preserved unchanged as branch/tag `2.0.0` at `1379b7af36eb0b11967c19fc019dd868a4b038e8`, created and verified before the 2.0.2 release push. CI Compose `main`, `2.0.2` and `latest` identify the new release.
