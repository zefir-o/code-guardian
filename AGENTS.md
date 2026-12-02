# Code Guardian Service

## Project overview

This directory contains the brief and Windows developer-environment helpers for a technical home assignment named **"Code Guardian"**. The requested product is a high-performance backend service that wraps the Trivy security scanner and processes very large security reports without exhausting memory.

The assignment's target repository is a GitHub fork of **OWASP NodeGoat**. The service must accept a GitHub repository URL, scan a clone of that repository with Trivy, and retain only vulnerabilities whose severity is `CRITICAL`. The design must remain viable in a constrained runtime such as a Kubernetes pod with 256 MB RAM and must handle Trivy JSON output of 500 MB or more.

**Current implementation status:** no application implementation is present. There is no `package.json`, lockfile, `tsconfig.json`, source directory, test suite, README, Dockerfile, or Compose file in this directory, and it is not currently a Git repository. Do not describe endpoints, build scripts, or tests as existing until they are added.

The authoritative assignment details are in `docs/Backend - Gadi .pdf`.

## Current directory layout

- `docs/Backend - Gadi .pdf`: assignment objectives, API contract, constraints, evaluation criteria, self-test, and submission requirements.
- `decisions.md`: the agreed design for the service (scope, API contract, layering, persistence, scanner modes, worker pool, security, observability, verification), including assumptions and trade-offs made where the brief is ambiguous. Implementation must follow it.
- `env.bat`: machine-specific Windows environment setup. It prepends several local tool locations to `PATH`, activates `c:/__p/etas/mcdcore/virtual_environment/Scripts/activate.bat`, and normally opens a new `cmd` window. Passing `-no-terminal` suppresses that window.
- `launch.bat`: calls `env.bat -no-terminal`, initializes the x64 Visual C++ environment using a hard-coded Visual Studio 18 Insiders path, and opens the current directory in VS Code.

These batch files are local development helpers, not a build or runtime system for Code Guardian. Their absolute paths are specific to this workstation and must not be treated as portable project dependencies.

## Required runtime architecture

The required design is asynchronous and explicitly separates **controller**, **service**, and **worker** responsibilities.

### Scan submission

- Expose `POST /api/scan` as a REST endpoint.
- Accept a GitHub repository URL as input.
- Do not wait for cloning or scanning to finish.
- Immediately return a `scanId` and status `Queued`.
- Trigger the scan as a background job.

### Background scan pipeline

1. Clone the submitted repository into a temporary directory.
2. Run Trivy and write its output to a JSON file.
3. Process the result incrementally with Node.js streams, using an object-by-object parser such as `stream-json` or `bfj`.
4. Filter and store only vulnerabilities with `Severity: "CRITICAL"`.
5. Delete both the cloned repository and the JSON result file after processing. Cleanup must also be considered on failure paths.

Loading the complete Trivy result into memory is a pass/fail violation. In particular, the assignment forbids `fs.readFile` and `JSON.parse` on scan results. A stream pipeline that processes chunks or individual objects is required; merely wrapping whole-file loading in asynchronous code does not satisfy the requirement.

### Status reporting

- Expose `GET /api/scan/:scanId`.
- Report one of the exact states `Queued`, `Scanning`, `Finished`, or `Failed`.
- Include the list of critical vulnerabilities when the state is `Finished`.

Error handling is an evaluation criterion. The implementation must define behavior for Trivy failures and operational failures such as a full disk, while preserving accurate job state and cleanup.

## Technology stack

The assignment establishes the following stack:

- **Node.js** for the backend and stream-based report processing.
- **TypeScript**, with proper interfaces and avoidance of `any`; type safety is an explicit evaluation criterion.
- **Trivy**, installed locally or run through Docker, as the scanning engine.
- **OWASP NodeGoat** as the repository to fork for the exercise.

No exact Node.js, TypeScript, parser-library, framework, or package-manager versions are specified, and no dependencies are installed in this directory. Confirm the actual manifests before using any framework or library-specific convention.

Optional extensions in the brief are:

- A very small **React** application that submits a repository URL, polls the status endpoint every two seconds, and displays finished results.
- A **GraphQL** API instead of REST, with a scan shape containing `id`, `status`, and `criticalVulnerabilities`.
- A `docker-compose.yml` with the application service limited to `mem_limit: 200m` to exercise the streaming implementation.

These are bonuses, not current components. The REST endpoints above are the baseline contract; GraphQL is an optional alternative rather than an additional implemented API.

## Build, run, and local environment

There are currently no dependency-install, build, start, lint, format, or test commands because no application manifest or source code exists. Do not invent commands such as `npm install` or `npm run build` until the corresponding scripts and lockfile are added.

The existing workstation helpers can be launched from Windows as follows:

- `env.bat`: configure the current helper environment and open a terminal.
- `env.bat -no-terminal`: configure it without opening another terminal.
- `launch.bat`: configure the helper environment, initialize the Visual C++ x64 tools, and launch VS Code.

They depend on the hard-coded Python virtual environment, Git, CMake, Java, clang-format, Visual Studio, and VS Code locations recorded in the scripts. They do not install Node.js dependencies, compile TypeScript, start Code Guardian, or run tests.

The assignment's post-build memory-check command is:

```sh
node --max-old-space-size=150 dist/index.js
```

`dist/index.js` does not exist yet; this command becomes applicable only after an implementation with that entry point has been built.

## Development conventions

Only conventions stated or directly implied by the assignment can currently be established:

- Preserve the controller/service/worker separation rather than placing cloning, scanning, parsing, and HTTP handling in one module.
- Use TypeScript interfaces for API and vulnerability data and avoid `any`.
- Keep memory use bounded by streaming Trivy output; never load or parse the complete report at once.
- Keep the asynchronous API contract and exact status values stable.
- Make temporary-repository and report-file cleanup reliable, including when processing fails.
- Surface scanner and filesystem failures as failed jobs rather than leaving jobs indefinitely queued or scanning.
- Keep optional frontend, GraphQL, and Docker work separate from the required backend path.

No formatter, linter, naming convention, module system, directory naming scheme, or code-comment standard is configured in the current directory. Match the implementation's own configuration once it exists rather than assuming one now.

## Testing and verification

No tests or test runner are currently present. The assignment's primary verification is behavioral and memory-focused:

1. Run the built server with a strict heap using `node --max-old-space-size=150 dist/index.js`.
2. Exercise a scan whose Trivy JSON output is at least 500 MB.
3. Verify that submission returns immediately with `Queued` and a `scanId`, and that status transitions remain observable through the status endpoint.
4. Verify that processing completes without loading the entire result into memory and returns only `CRITICAL` vulnerabilities.
5. Verify removal of both the temporary clone and Trivy JSON file, including after scanner or filesystem failures.
6. Exercise Trivy failure and disk-full behavior and confirm that the job becomes `Failed` with appropriate error handling.
7. If the Docker bonus is implemented, also verify streaming under the Compose `mem_limit: 200m` setting.

For the optional React client, verify submission, two-second polling, and result display after `Finished`. Passing a small-report test alone is not evidence that the out-of-memory requirement is satisfied.

## Security considerations

- Scan input crosses a trust boundary: it is an externally supplied GitHub repository URL that leads to local clone and scanner operations. When implementing process execution, do not interpolate the raw URL into a shell command.
- Trivy reports can be extremely large and are the central denial-of-service risk in this assignment. Preserve streaming and bounded-memory processing throughout the pipeline, including result extraction.
- `env.bat` and `launch.bat` contain credential-like values in commented-out Conan authentication lines. They remain sensitive even though the commands are disabled: do not copy their values into new files, output, or documentation, and do not uncomment them as part of ordinary setup. Use an external credential mechanism if authentication is needed.
- Temporary clones and reports may contain proprietary source and vulnerability details. The required post-processing deletion should be preserved on both successful and failed scans.

## Delivery and deployment expectations

The assignment requires submission as a public GitHub repository with a `README.md` explaining how to run the service. Neither that repository nor the README exists in the current directory.

There is no implemented deployment process. The constrained Kubernetes pod is a runtime assumption for design and testing, not an included Kubernetes manifest. Docker Compose with a 200 MB application memory limit is optional bonus work; it should not be documented as existing deployment infrastructure until added.
