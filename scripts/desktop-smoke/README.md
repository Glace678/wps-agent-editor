# Real Tauri v2 Desktop Container Smoke Harness

Zero-intrusion desktop container smoke harness for `office-agentic` (Tauri v2).
This harness launches the real compiled `office-agentic` binary in an isolated
runtime data directory without mocking `window.__TAURI_INTERNALS__`, without
modifying business code, and without relaxing production CSP (`src-tauri/tauri.conf.json`)
or `AccessRegistry` permissions.

It serves as the Wave 1 foundation handed off directly to **Loop 10** and
subsequent single-scenario desktop E2E PRs.

## Quick Start

```bash
# List registered native scenarios
npm run test:desktop:smoke -- --list-scenarios

# Run default scenario against a compiled release binary
npm run test:desktop:smoke -- --scenario container-startup --report /tmp/desktop-smoke-report.json

# Run against an explicit binary path (e.g. extracted AppImage AppRun or custom build)
npm run test:desktop:smoke -- --scenario container-startup --binary /path/to/office-agentic

# Run against a debug binary (automatically serves out/renderer via serve-prod-renderer.mjs with strict production CSP)
npm run test:desktop:smoke -- --scenario container-startup --profile debug
```

## CLI Arguments

| Flag | Default | Description |
| --- | --- | --- |
| `--scenario <name>` | `container-startup` | Registered native scenario to execute. |
| `--binary <path>` | `src-tauri/target/<profile>/office-agentic[.exe]` | Explicit path to the Tauri desktop executable or extracted `AppRun`. |
| `--profile <mode>` | `release` | Build profile: `release`, `debug`, or `bundle`. In `debug` mode, the harness starts `scripts/serve-prod-renderer.mjs` enforcing `app.security.csp` from `src-tauri/tauri.conf.json`. |
| `--report <path>` | *(stdout only)* | Writes the formatted JSON report to disk in addition to stdout. |
| `--observe-ms <ms>` | `8000` | Observation window in milliseconds (`200`–`120000`). Must be less than `--timeout-ms`. |
| `--timeout-ms <ms>` | `60000` | Hard execution timeout in milliseconds (`1000`–`300000`). |
| `--renderer-dir <path>` | `out/renderer` | Overrides the static renderer directory passed to `scripts/serve-prod-renderer.mjs` in `debug` mode. |
| `--headless` / `--no-headless` | `true` on Linux | On Linux headless, wraps launch with `dbus-run-session -- xvfb-run -a -s '-screen 0 1440x900x24' env NO_AT_BRIDGE=1 WEBKIT_DISABLE_COMPOSITING_MODE=1`. |
| `--keep-temp` | `false` | Keeps the isolated runtime temp directory after teardown for post-mortem inspection. |
| `--list-scenarios` | `false` | Prints registered scenarios as JSON and exits `0`. |
| `--help`, `-h` | `false` | Prints CLI usage and exits `0`. |

## Exit Codes

| Code | Constant | Meaning |
| --- | --- | --- |
| `0` | `EXIT_CODES.OK` | Scenario passed, backend proof verified, zero CSP violations, zero residual orphan processes. |
| `1` | `EXIT_CODES.SCENARIO_FAILED` | Scenario assertion failed, container crashed prematurely, CSP violation detected, or orphan process survived teardown. |
| `2` | `EXIT_CODES.INVALID_ARGS` | Unknown CLI flag, invalid numeric bound, or unknown `--scenario`. |
| `3` | `EXIT_CODES.MISSING_PREREQUISITE` | Host is missing the compiled `office-agentic` binary, `xvfb-run`, or `dbus-run-session`. Never silently skips or fakes pass. |

## Isolated Runtime Data Directories

To guarantee zero host profile pollution across runs, `createIsolatedEnvironment()` creates a temporary root under `os.tmpdir()` and sets:

- **Linux**: `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` -> Rust `app_data_dir()` resolves to `<tmp>/xdg-data/com.officeagentic.editor/v2`.
- **Windows**: `APPDATA`, `LOCALAPPDATA` -> Rust `app_data_dir()` resolves to `<tmp>\AppData\Roaming\com.officeagentic.editor\v2`.
- **macOS**: `HOME` -> Rust `app_data_dir()` resolves to `<tmp>/macos-home/Library/Application Support/com.officeagentic.editor/v2`.

Regardless of pass, failure, or timeout, the harness executes `SIGTERM` -> grace wait -> `SIGKILL` against the child process group and tracked descendants (including `WebKitWebProcess` and `WebKitNetworkProcess`), then removes the temporary directory in `finally`.

## JSON Report Schema (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "ok": true,
  "scenario": "container-startup",
  "platform": {
    "os": "linux",
    "nodePlatform": "linux",
    "arch": "x64",
    "displayMode": "xvfb-headless",
    "webviewEngine": "webkit2gtk"
  },
  "commit": "<git-head-sha>",
  "buildProfile": "release",
  "binaryPath": "<resolved-binary-path>",
  "cspContract": {
    "source": "src-tauri/tauri.conf.json",
    "sha256": "<sha256-of-app.security.csp>",
    "enforcedVia": "embedded"
  },
  "processTree": {
    "rootPid": 12345,
    "observedAt": "2026-12-28T00:00:00.000Z",
    "processes": [],
    "webviewProcesses": [],
    "residualPidsAfterTeardown": []
  },
  "backendProof": {
    "appDataV2Dir": "<isolated-v2-dir>",
    "v2DirExists": true,
    "fileSession": { "relativePath": "v2/file-session.json", "exists": true, "validJson": true, "bytes": 42, "error": null },
    "recentFiles": { "relativePath": "v2/recent-files.json", "exists": true, "validJson": true, "bytes": 28, "error": null },
    "fileHistory": { "relativePath": "v2/file-history", "exists": true, "isDirectory": true, "entryCount": 0, "error": null },
    "entries": ["file-history", "file-session.json", "recent-files.json"],
    "hasPersistedFiles": true,
    "verified": true,
    "invalidJsonArtifacts": []
  },
  "cspViolations": [],
  "elapsedMs": 8250,
  "diagnostics": {
    "exitCode": 0,
    "signal": "SIGTERM",
    "missingPrerequisites": [],
    "errors": [],
    "stdoutTail": "",
    "stderrTail": ""
  }
}
```

## Loop 10 Scenario Registration Interface

Follow-up single-scenario PRs and Loop 10 extensions register scenarios via `registerScenario()` exported by `scripts/desktop-smoke/run-desktop-smoke.mjs`:

```js
import { registerScenario } from './run-desktop-smoke.mjs'

registerScenario({
  name: 'file-roundtrip',
  description: 'Opens a fixture file in the real container and verifies backend v2 persistence.',
  appArgs: [],
  evaluate(context) {
    // Inspect context.backendProof, context.processTree, context.cspViolations, context.teardown
    return {
      ok: context.backendProof.verified && context.cspViolations.length === 0,
      failures: [],
    }
  },
})
```

All reports emitted by registered scenarios are validated by `validateSmokeReport()` before output.

## Cross-Platform Real-Machine Verification Checklist

| Platform / WebView Engine | Wrapper / Isolation | Status | Verification Notes |
| --- | --- | --- | --- |
| **Linux x86_64 (`WebKit2GTK 4.1` + Xvfb)** | `dbus-run-session -- xvfb-run -a -s '-screen 0 1440x900x24' env NO_AT_BRIDGE=1 WEBKIT_DISABLE_COMPOSITING_MODE=1` + `XDG_DATA_HOME`/`XDG_CONFIG_HOME`/`XDG_CACHE_HOME` | Verified in Linux/Xvfb sandbox | Harness self-tests, process-group `SIGTERM` -> `SIGKILL` orphan cleanup, prerequisite diagnostics, and CSP contract loading verified on Linux. |
| **Windows x86_64 / aarch64 (`WebView2`)** | Direct launch + `APPDATA`/`LOCALAPPDATA` isolation + `taskkill /T` -> `taskkill /F /T` | Pending real Windows runner verification | Verify `msedgewebview2.exe` teardown and `AppData\Roaming\com.officeagentic.editor\v2` persistence on `windows-2022` / `windows-11-arm`. |
| **macOS x86_64 / aarch64 (`WKWebView`)** | Direct launch + isolated `HOME` + Unix process-group `SIGTERM` -> `SIGKILL` | Pending real macOS runner verification | Verify `com.apple.WebKit` child process observation and `$HOME/Library/Application Support/com.officeagentic.editor/v2` persistence on `macos-15`. |
