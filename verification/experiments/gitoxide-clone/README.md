# gitoxide shallow-clone experiment

This isolated experiment uses the official **gitoxide v0.62.0** `max-pure` Linux x86-64 musl artifact. The Dockerfile verifies its SHA-256 digest (`bdd6fa1cb52cee3485d5febd9410da5685e2efce30e7053beb106eda0c7e271e`) before extracting `gix`.

The measured command is:

```sh
gix clone --depth 1 --no-tags --ref refs/heads/master \
  https://github.com/torvalds/linux /work/linux
```

Git is used only after a successful clone to verify HEAD and shallow metadata. No memory-tuning flags are applied. Node, Prisma, Trivy, and Code Guardian are not running in the container.

Run through WSL Ubuntu:

```sh
EVIDENCE_DIR="$PWD"/tmp/memory-evidence/gitoxide-linux-100m-20261206 \
LIMIT_BYTES=100000000 \
  bash verification/experiments/gitoxide-clone/run-wsl.sh
```

The runtime limit defaults to 100,000,000 bytes with swap disabled. The workspace is an anonymous disk volume, not tmpfs. Success requires a completed shallow clone, resolved HEAD, at least 1 GiB of apparent data, no OOM, and a peak within the effective cgroup limit. The container and workspace are removed afterward; the image/build cache remain for reproduction and require separately approved cleanup.

The official project warns that its binaries may remain unstable and should not be relied upon in scripts. This experiment does not establish production API stability.

## Current configuration controls

The pinned binary's `gix --help` and `gix config-tree` expose these relevant controls:

- `--threads 1` limits operation-wide workers. `pack.threads=1` and `checkout.workers=1` are also recognized; unlike standard Git, gitoxide otherwise defaults to all cores.
- `GIX_PACK_CACHE_MEMORY` overrides `core.deltaBaseCacheLimit`. The current default is a 64-slot delta-base LRU with a **96 MB** cap. Historical examples using `GITOXIDE_PACK_CACHE_MEMORY` use an obsolete spelling for this experiment.
- `GIX_OBJECT_CACHE_MEMORY` controls `gitoxide.objects.cacheLimit`; zero/omitted means no object cache.
- `core.bigFileThreshold` is supported and can reduce large-object materialization.
- `GIT_ALLOC_LIMIT` caps individual allocations caused by untrusted object data; this is a safety/admission cap, not a total-RSS guarantee.
- `core.packedGitLimit` is not applicable to gitoxide's implementation, and `core.packedGitWindowSize` is not implemented.

The earlier memory discussion also documents per-worker intermediate decompressed objects, so thread count matters independently of cache limits. See the [checkout benchmark discussion](https://github.com/GitoxideLabs/gitoxide/discussions/349) and [index-pack memory discussion](https://github.com/GitoxideLabs/gitoxide/discussions/46).

## Tuned 100 MB result

`GITOXIDE_LOW_MEMORY=true` selects one operation thread, one pack/checkout worker, `GIX_PACK_CACHE_MEMORY=1MB`, `GIX_OBJECT_CACHE_MEMORY=0`, `GIT_ALLOC_LIMIT=64MB`, and `core.bigFileThreshold=1m`.

This profile completed indexing, delta resolution, and pack-index creation, then was **OOM-killed during checkout** with 38,646 regular files and 680,426,532 residual apparent bytes. Its **102,256,640-byte** peak exceeded the 99,999,744-byte effective limit by **2,256,896 bytes**. Evidence: `tmp/memory-evidence/gitoxide-linux-100m-low-memory-20261206/`.

No production adoption occurred.

## 2026-12-06 result

The default gitoxide clone was **OOM-killed with exit 137** after approximately 67 seconds. It had indexed 103.8k objects and decompressed 1.4 GB, but checkout had not completed. Only **301,636,820 apparent bytes** and **18 regular files** remained, and no revision was resolved.

The effective limit was **99,999,744 bytes**; the recorded peak was **101,380,096 bytes**, exceeding it by **1,380,352 bytes**. Docker reported `oomKilled=true`.

Evidence: `tmp/memory-evidence/gitoxide-linux-100m-20261206/`. No production adoption occurred.

Sources:

- [gitoxide project and shallow-clone example](https://github.com/GitoxideLabs/gitoxide)
- [Official v0.62.0 release API metadata and artifact digest](https://api.github.com/repos/GitoxideLabs/gitoxide/releases/latest)
