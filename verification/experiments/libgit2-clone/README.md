# libgit2 shallow-clone experiment

This directory is an isolated verification experiment. It is not production application code and does not modify the Code Guardian image or `RepositoryCloner` implementation.

The C helper uses libgit2 `git_clone_options` with `fetch_opts.depth = 1`, one branch (`master`), tags disabled, and full checkout. The target is `https://github.com/torvalds/linux`.

Run through WSL Ubuntu:

```sh
EVIDENCE_DIR="$PWD"/tmp/memory-evidence/libgit2-linux-100m-20261205 \
  bash verification/experiments/libgit2-clone/run-wsl.sh
```

The runtime container uses `LIMIT_BYTES` (default 100,000,000) with swap disabled. `LIBGIT2_LOW_MEMORY=true` enables the tuned profile described below. The workspace is an anonymous Docker volume, not memory-backed tmpfs. Success requires a completed shallow clone, a resolved 40-character revision, at least 1 GiB of apparent repository data, no OOM, and a whole-container peak no greater than the page-aligned cgroup limit. The harness removes the container and workspace afterward. The experimental image and Docker build cache remain for reproduction and can be removed separately with explicit cleanup approval.

## 2026-12-05 result

Using Debian trixie's libgit2 **1.9.0**, the clone was OOM-killed with exit **137** after approximately 68 seconds. The effective limit was **99,999,744 bytes**; the recorded whole-container peak was **114,184,192 bytes**, exceeding it by **14,184,448 bytes**. The incomplete repository contained **681,435,355 apparent bytes** and **38,637 regular files**. No revision was resolved.

This is a failed 100 MB result, not evidence about whether a differently tuned helper or a 200 MB run can pass. No production adoption is justified by this experiment.

## Tuned profile

`LIBGIT2_LOW_MEMORY=true` disables object caching, sets the cache budget to zero, limits mmap windows to 32 KiB, total mappings to 8 MiB and eight files, and caps downloaded packs at 1,000,000 objects and 64 MiB per declared object. The pack caps are admission/safety limits, not general memory guarantees, and can reject valid repositories.

### Tuned 100 MB result

The profile was still OOM-killed with exit 137. The peak was **115,658,752 bytes** against the **99,999,744-byte** effective limit, exceeding it by **15,659,008 bytes**. The clone remained incomplete at 681,435,355 apparent bytes. Evidence: `tmp/memory-evidence/libgit2-linux-100m-low-memory-20261205/`.

### Tuned 200 MB result

The shallow clone and full checkout **completed without OOM** at revision `b95a6d4916b4ac6812a0d7b848b04d3bff185d83`, producing **1,992,123,388 apparent bytes** and **97,307 regular files** in approximately 68 seconds. However, the **202,362,880-byte** whole-container peak exceeded the **199,999,488-byte** effective limit by **2,363,392 bytes**, so the strict resource verdict is `limit_exceeded`. Evidence: `tmp/memory-evidence/libgit2-linux-200m-low-memory-20261205/`.

This proves only that tuned libgit2 completed a ≥1 GiB clone in this environment. It does not prove 200 MB compliance or that Node, report processing, and Trivy can share that budget. No production adoption has occurred.
