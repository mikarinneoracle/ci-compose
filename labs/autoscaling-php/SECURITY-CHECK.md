# Apache/PHP lab: security check, 2026-11-02

Image: `mikarinneoracle/ci-compose-autoscaling-php:0.1.0` (Docker Hub).
Original FRA OCIR copy: `fra.ocir.io/fr2nn44e4hr7/ci-compose-autoscaling-php:0.1.0`.
Original scanned index (also retained in FRA OCIR): `sha256:8ec72daf360d5aa00aa0ba92fda09c2362922d4936ba5120ab4828558f3bbd85`.
Docker Hub `0.1.0` was updated on 2026-11-02 with the shared-volume log-path fix:
`sha256:892def79c586f1bc8006b5b1d0a0740efa4f7053d556bb8c9c0d4ef9b0fc9a57`.
The fix redirects Apache's global logs to stdout/stderr so an EMPTYDIR mounted
at `/var/log` cannot hide a required log directory. Both architectures passed
the HTTP/work-queue test with an empty `/var/log` mount. Package-install layers
were reused unchanged; the package scan reports below refer to the original
index, rather than a new scan of this image update. This update also adds a PHP
piped log handler for shared application/controller JSON logging. HTTP tests
confirmed shared-file output, original request paths, query-value exclusion and
continued logging after rotation on both architectures. No packages were added.

| Check | Result |
| --- | --- |
| PHP runtime, both architectures | `8.5.12` / Alpine packages `8.5.12-r0` |
| Apache runtime, both architectures | `2.4.69` / Alpine package `2.4.69-r0` |
| OS | Alpine `3.24.3`, 32 packages |
| Trivy | `0.76.1`, vulnerability DB refreshed 2026-11-02 |
| arm64 package scan | 0 known vulnerabilities, all severities included |
| amd64 package scan | 0 known vulnerabilities, all severities included |
| Effective HTTP `session.upload_progress.enabled` | `0` |
| Effective HTTP `file_uploads` | `0` |
| Fatal error backtraces | Disabled in PHP configuration and Apache admin configuration |

PHP 8.5.12 fixes **CVE-2026-109618** and **CVE-2026-109619**.
The subsequent session-upload-progress issue **CVE-2026-115560** is handled
by disabling that feature before request initialization, as PHP recommends;
this is a configuration mitigation, not a claim of a new PHP runtime patch.
The app never changes session serialization or starts a session.
See [PHP's October advisories](https://www.php.net/archive/2026.php#2026-10-21-5).

Apache's current checked security release is 2.4.69; see
[Apache's vulnerability history](https://httpd.apache.org/security/vulnerabilities_24.html).
The final Alpine runtime does not include the initial Debian trial image's
Brotli/cURL libraries or build-tool/header packages. Apache status and directory
listing modules are disabled. Requests have no user-selected shell commands,
files, uploads, database or remote URL to fetch.

The first Debian-based trial was rejected after package scanning. The final
Alpine image above is the one tested and published. No scanner ignore list or
`--ignore-unfixed` filter was used.

Runtime test on both architectures: eight parallel `/work` requests with
`IDLE_MS=150`, `APP_WORKERS=1`. Longest client response: arm64 1214 ms,
amd64 1245 ms. Static `/ready` during the load: arm64 104 ms, amd64 122 ms.
The test also verified PHP/Apache versions, disabled uploads, replica identity
and rejection of POST requests to `/work`.

Raw reports: [arm64](security/trivy-arm64.json), [amd64](security/trivy-amd64.json).
Scanned platform manifests:

- amd64: `sha256:2e2c63c1a031f55533b2076afc8bed7fbae93fca0060690925f85682c742dfe2`
- arm64: `sha256:2d1ed715d1b1383c1980ff95e7e455d71f6b3bbdcb3e7d70276af2614d621646`

These findings describe this image and the advisory/database state on the check
date. They do not guarantee freedom from undiscovered vulnerabilities or future
advisories. OCI end-to-end creation and scale-out still require cloud testing.
