# Virtuoso Bridge panel for Orca

Monitor and interact with a Cadence Virtuoso Bridge daemon from Orca's status bar and right sidebar. The plugin runs a trusted Node worker on the Orca host; install only if you trust its code and the configured daemon. Requires Orca `1.4.248` or newer.

## Quick Start (Try Locally Without Virtuoso)

New installations show `Virtuoso offline` until a Virtuoso Bridge daemon is reachable on the configured TCP endpoint (default `127.0.0.1:65432`). You can test the full plugin workflow immediately—including offline-to-online transitions, `schCheck`, and PNG screenshot preview—using the bundled local mock daemon:

```bash
node scripts/mock-daemon.mjs \
  --port 65432 \
  --cell analogLib/inv_x1/schematic \
  --screenshot /tmp/virtuoso-mock.png
```

Then in Orca:
1. Open **Orca Settings → Plugins → Virtuoso Bridge**.
2. Confirm **Daemon host** is `127.0.0.1` and **Daemon port** is `65432`.
3. Optionally set **Local screenshot PNG path** to `/tmp/virtuoso-mock.png`.
4. Open **Virtuoso Bridge** in the right sidebar and click **Refresh** or **Run schCheck**. Stop (`Ctrl+C`) and restart the mock daemon to verify offline-to-online recovery.

## Real Virtuoso Setup

1. Start Virtuoso Bridge Lite (RAMIC daemon) or a compatible SKILL IPC bridge daemon inside Cadence Virtuoso. See [docs/skill-daemon-setup.md](./docs/skill-daemon-setup.md) for the SKILL IPC setup, SSH port-forwarding instructions, and security checklist.
2. If Virtuoso runs on a remote EDA workstation, forward the daemon port over SSH:
   ```bash
   ssh -N -L 65432:127.0.0.1:65432 user@eda-host
   ```
   The daemon accepts SKILL commands and must only bind to `127.0.0.1`—never expose it to untrusted networks.
3. Install this repository as an Orca plugin and approve the trusted worker and `settings:own` capability when prompted.
4. Configure **Daemon host** and **Daemon port** in **Orca Settings → Plugins → Virtuoso Bridge** (defaults: `127.0.0.1:65432`).
5. Open **Virtuoso Bridge** in the right sidebar. The worker polls every 30 seconds while online and backs off to at most 300 seconds when offline; use **Refresh** for an immediate update.

## Protocol Overview (`\x02` / `\x15` TCP Socket)

The worker communicates over a raw half-open TCP socket (`allowHalfOpen: true`)—no HTTP server is required:

- **Request**: UTF-8 JSON `{"skill":"<SKILL expression>","timeout":10}` followed by client write-side close (`FIN`).
- **Success response**: leading `0x02` (`\x02`, STX) byte + UTF-8 payload, followed by server close (`FIN`).
- **Error response**: leading `0x15` (`\x15`, NAK) byte + error message, followed by server close (`FIN`).
- **Hardening**: requests per `(host, port)` are serialized FIFO, overlapping refreshes coalesce, socket responses are capped at `1 MiB`, and hung or abruptly dropped connections time out/recover cleanly without deadlocking subsequent calls.

For full wire details, built-in SKILL queries, and raw probe commands, see [docs/protocol.md](./docs/protocol.md).

## Actions and Output

- **Run schCheck**: executes `schCheck` on the current edit cellview and shows pass/fail (`t` / `nil`) or SKILL errors in the panel. Consult the Virtuoso CIW for detailed warnings and errors. The operation can modify schematic check state.
- **Screenshot preview**: set **Local screenshot PNG path** to an absolute local file path on the Orca host. The worker verifies the PNG header, enforces an **8 MiB** limit, and transfers base64 data to the panel in bounded **256 KiB** chunks. Previews work even while the daemon is offline. Paths are never interpreted as URLs.
- **Compare local netlists**: set both **First local netlist path** and **Second local netlist path** to absolute local UTF-8 files (each up to **2 MB**). Normalizes `\r\n` to `\n` and reports whether the text matches (not an electrical equivalence / LVS check).

## Development & Verification

With the Orca CLI installed:

```bash
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

Stand-alone mock daemon unit tests also run directly under Node.js 20+:

```bash
node --test scripts/mock-daemon.test.mjs
```

See `.github/workflows/validate.yml` for the automated CI checks (manifest validation, TypeScript type-checking, and full worker + mock daemon unit test suites).
