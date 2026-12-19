# What's new in sidecars 2.0.3

**Released for demos and testing.** All five images are published on Docker Hub for Linux AMD64 and ARM64. New configurations default to 2.0.3. Review saved image references before upgrading existing deployments.

All five images run as a non-root user, use OCI SDK 2.150.0 and ship without a shell. **Check shared volume permissions before upgrading.** Each writer needs access to its output directory, and applications that read secrets or wallets need access to files created with mode `0600`. [Deployment checks](#deployment-checks)

| Sidecar | Changes in 2.0.3 |
| --- | --- |
| VaultReader | Refreshes the current secret every five minutes by default. Retries failed reads and atomically replaces the file after a successful refresh. Applications must reopen the file to see new values. |
| LogWriter | Slows log intake when OCI Logging falls behind. Gives each entry a UUID, reuses it on retries and allows up to 15 seconds for pending writes at shutdown. |
| OsReader | Reads every page of the bucket listing and streams objects to temporary files. Rejects unsafe paths and replaces an existing file only after the download succeeds. |
| AdbWallet | Checks archive paths and extraction limits, writes each wallet file atomically and accepts a mounted password through `wallet_password_file`. |
| CIComposeAutoscaler | Uses the same non-root runtime and updated SDK as the gallery images. If you enable controller file logging, make the log directory writable by UID 1000. |

## Verification

On December 19, 2026, all ten local Linux builds passed image tests on ARM64 and AMD64. Trivy reported zero known OS or npm vulnerabilities in those builds at scan time. Local tests also covered interrupted downloads, secret rotation, transient logging failures and log rotation.

The published images also passed Trivy scans on both platforms on December 19, 2026. A standalone OCI test confirmed that OsReader downloaded files, VaultReader and AdbWallet created non-empty files, and LogWriter delivered the checks to OCI Logging. The controller was tested locally. The OCI test mounted all four volumes in every container. Containers with the same UID can read one another's files on shared mounts even with mode `0600`.

## Docker Hub manifests

| Image | Multi-platform index digest |
| --- | --- |
| `mikarinneoracle/ci-sidecar-os:2.0.3` | `sha256:680c78f415d731072e013e2197c33a7ff3524d247b9ba77c288a1249b3ffc7c4` |
| `mikarinneoracle/ci-sidecar-log:2.0.3` | `sha256:b0b1c51eb7ce527d580d852f21b0163ac188ba7da04095be2870701d7a51d210` |
| `mikarinneoracle/ci-sidecar-vault:2.0.3` | `sha256:519c8945d92646c9f60ed1d437cfdeaa533f2231095004a57d1f31a5d7f8f568` |
| `mikarinneoracle/ci-sidecar-adbwallet:2.0.3` | `sha256:d0d574b92fbe8fa2ad4de688d7412323fbea3d75f5b7ac4731b51cdb3acbbf41` |
| `mikarinneoracle/ci-sidecar-autoscaler:2.0.3` | `sha256:de58f761d39d74de3945acfc328f46dcc69e083b9221421d920d05d0b61413f7` |

## Build and test locally

The four gallery sources are based on the published 2.0.2 ARM64 images. The controller builds from `server/autoscaling`.

Run from the repository root with Node 22.23.5 and Docker Buildx configured for both architectures.

```bash
for dir in sidecars/{os,vault,log,adbwallet} server/autoscaling; do
  npm ci --prefix "$dir" --ignore-scripts
done
node --test sidecars/sidecars.test.js
bash scripts/publish-sidecars.sh 2.0.3 --local
node scripts/test-sidecar-images.js 2.0.3
node scripts/test-autoscaler-logwriter.js
```

Local tags use `2.0.3` for ARM64 and `2.0.3-amd64` for AMD64. The separate `--publish` mode builds a multi-platform registry index. Scan the published digests again before switching defaults.

## Deployment checks

- The images use UID 1000 and GID 1000, except LogWriter which uses GID 33 for the PHP demo's Debian www-data logs. Check actual mount ownership on OCI. Writers require a writable directory and readers need directory traversal and file read permission. The runtime has no shell. Mount optional OCI configuration and key files so the runtime UID can read them.
- VaultReader refreshes CURRENT every 300000 ms by default. Set `reload_delay=0` for a single successful read. Failed reads retry with backoff and preserve the previous file. A consumer must reopen the file to pick up rotation. The PHP demo copies it once at startup. Verify readiness with delayed secret delivery.
- VaultReader and AdbWallet write private files (0600) via same-directory rename. Use a dedicated shared volume and mount it read-only on the consumer. Wallet replacement is atomic per file. Set `wallet_password_file` to read a mounted password instead of supplying `wallet_password`. Keep the mount readable by UID 1000.
- OsReader streams objects from every page. Use a dedicated output volume writable only by OsReader. Failed objects leave previous files intact. Bucket deletions do not remove local files.
- The application writes to the log volume. LogWriter only reads the file and sends entries to OCI Logging, so give it a read-only mount when configuring mounts per container.
- LogWriter applies backpressure, retries transient delivery failures up to five times with the same entry UUID and allows 15 seconds to drain on shutdown. Delivery is best effort. Long outages, rotation and process termination can lose records. Check actual OCI Logging ingestion and controller log rotation.
