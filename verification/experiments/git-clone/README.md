# Restrictive standard-Git shallow-clone experiment

This is isolated verification tooling, not production application code. It clones `https://github.com/torvalds/linux` with Git 2.47.3 from Debian trixie, `--depth 1`, `--single-branch`, tags disabled, and full checkout. Node, Prisma, Trivy, and the Code Guardian application are not present in the measured container.

Run through WSL Ubuntu:

```sh
EVIDENCE_DIR="$PWD"/tmp/memory-evidence/git-linux-100m-restrictive-20261205 \
LIMIT_BYTES=100000000 GIT_PROFILE=restrictive \
  bash verification/experiments/git-clone/run-wsl.sh
```

`LIMIT_BYTES` defaults to 100,000,000 and swap is disabled. The workspace is an anonymous Docker volume, not tmpfs. Success requires a completed shallow clone, resolved HEAD, at least 1 GiB of apparent data, no OOM, and a whole-container peak within the page-aligned limit. The harness removes the container and workspace afterward. The experimental image and build cache remain for reproduction and require separately approved cleanup.

## Documented configuration scope

The [Git configuration documentation](https://www.kernel.org/pub/software/scm/git/docs/git-config.html) distinguishes pack creation from clone reception:

- `pack.windowMemory` and `pack.deltaCacheSize` document `git pack-objects`; they are not reliable client-side received-pack limits. Their defaults are unlimited and 256 MiB respectively.
- `pack.threads=1` avoids the documented delta-search memory multiplication in pack creation. The configuration entry does not document a clone/index-pack guarantee.
- `core.packedGitWindowSize` defaults to 1 GiB on 64-bit mmap builds; `core.packedGitLimit` defaults to 32 TiB; `core.deltaBaseCacheLimit` defaults to 96 MiB per thread. These are directly relevant to pack access.
- `core.bigFileThreshold` defaults to 512 MiB; large objects at or above the threshold are streamed by commands including `index-pack` and are excluded from delta-compression attempts.
- `checkout.workers=1` is already the default. Values below one select logical-CPU parallelism. Setting one does not change default checkout behavior.
- `pack.packSizeLimit` concerns repacking to files, not a received clone's hard memory limit. `http.postBuffer` concerns smart-HTTP POSTs and is not a clone receive-memory setting.

## Profiles

Both profiles use one pack thread, `pack.window=1`, `core.bigFileThreshold=1m`, and one checkout worker.

| Setting | `restrictive` | `ultra` |
| --- | ---: | ---: |
| `pack.windowMemory` | 1 MiB | 1 byte |
| `pack.deltaCacheSize` | 1 MiB | 1 byte |
| `core.packedGitWindowSize` | 4 KiB | 1 KiB |
| `core.packedGitLimit` | 8 MiB | 1 MiB |
| `core.deltaBaseCacheLimit` | 1 MiB | 1 byte |

## 2026-12-05 results

Every run completed the same shallow revision `b95a6d4916b4ac6812a0d7b848b04d3bff185d83` with full checkout and no OOM. Every run nevertheless failed its strict peak check.

| Profile / configured limit | Apparent bytes | Regular files | Elapsed | Peak | Effective limit | Excess |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `restrictive` / 100,000,000 | 1,992,910,909 | 97,320 | 104.7 s | 107,307,008 | 99,999,744 | 7,307,264 |
| `ultra` / 100,000,000 | 1,995,245,862 | 97,320 | 134.7 s | 108,417,024 | 99,999,744 | 8,417,280 |
| `restrictive` / 200,000,000 | 1,992,766,505 | 97,320 | 51.7 s | 213,307,392 | 199,999,488 | 13,307,904 |

Evidence directories:

- `tmp/memory-evidence/git-linux-100m-restrictive-20261205/`
- `tmp/memory-evidence/git-linux-100m-ultra-20261205/`
- `tmp/memory-evidence/git-linux-200m-restrictive-20261205/`

The completed clones demonstrate functional resilience under these isolated settings, not 100/200 MB compliance. They also do not include the Node service, its directory walks, report processing, or Trivy. No production adoption has occurred.
