# SKILL Daemon Setup & Local Testing Guide

This guide covers:
1. Connecting `orca-virtuoso-bridge` to a real Cadence Virtuoso CIW session (local or remote over SSH).
2. Understanding the RAMIC daemon TCP and Virtuoso IPC protocols.
3. Testing offline-to-online transitions, `schCheck`, and PNG screenshot loading locally without Cadence Virtuoso using `scripts/mock-daemon.mjs`.

## Architecture

```text
+-----------------------+      Orca IPC       +------------------------+
|  Orca Sidebar Panel   | <-----------------> | Trusted Node Worker    |
|  (src/panel.html)     |  bridge.refresh     | (src/worker.ts)        |
+-----------------------+  bridge.check       +-----------+------------+
                           bridge.image                   |
                           bridge.compare                 | TCP (half-open JSON)
                                                          | 127.0.0.1:65432
                                                          v
                                              +------------------------+
                                              | SSH Tunnel (optional)  |
                                              | -L 65432:127.0.0.1:... |
                                              +-----------+------------+
                                                          |
                                                          v
                                              +------------------------+
                                              | Virtuoso Bridge Daemon |
                                              | (\x02 OK / \x15 Error) |
                                              +-----------+------------+
                                                          | stdin/stdout IPC
                                                          v
                                              +------------------------+
                                              | Cadence Virtuoso CIW   |
                                              | (ipcBeginProcess +     |
                                              |  errsetstring)         |
                                              +------------------------+
```

---

## Option A: Real Cadence Virtuoso Setup

### 1. Start the Bridge Daemon in Virtuoso

Install and configure Virtuoso Bridge Lite according to its own setup instructions. Run `virtuoso-bridge start`, then execute the CIW `load(...)` command printed by that tool. Check `virtuoso-bridge status` and note the daemon port. The setup loads `ramic_bridge.il`, which starts the daemon as a child of Virtuoso through `ipcBeginProcess`. Its Python daemon receives **positional** bind host and port arguments; it is not a standalone SKILL evaluator and needs the Virtuoso IPC connection.

For a direct RAMIC setup, configure `RB_DAEMON_PATH`, `RB_PYTHON_PATH`, and `RB_PORT` before loading the supplied `ramic_bridge.il`; use the RAMIC monitor to select Local and restart the daemon: the supplied loader defaults `RBLocal` to `nil` (all interfaces). The loader invokes the Python daemon with the bind address and port as positional arguments, equivalent to `python3 ramic_bridge_daemon_3.py 127.0.0.1 65432` in its IPC process command. Running that command directly in a terminal does not establish the Virtuoso IPC handlers.

### Wire protocol

The worker opens a TCP connection and sends UTF-8 JSON such as `{"skill":"1+1","timeout":10}`, then half-closes its write side so the daemon sees EOF while the client can still receive a reply. The daemon sends the SKILL expression through its stdout to Virtuoso. Virtuoso evaluates it and replies over IPC with a leading STX (`0x02`) for success or NAK (`0x15`) for failure, followed by the payload and the RS (`0x1e`) terminator. The daemon removes the IPC terminator and returns the marker and payload over TCP, then closes the connection. The worker reads until close and accepts STX or reports NAK as an error. The worker's default total request deadline is 11 seconds, including time spent queued; the JSON daemon timeout is 10 seconds.

The bundled mock implements the TCP-facing contract, not the Virtuoso IPC process. See [protocol.md](./protocol.md) for the queries and a manual probe.

### 2. SSH Port Forwarding (Remote EDA Servers)

When Cadence Virtuoso runs on a remote Linux EDA workstation and Orca runs on your laptop, forward the daemon port over SSH:

```bash
ssh -N -L 65432:127.0.0.1:65432 <user>@<eda-host>
```

On shared servers, pick a unique port per user (for example `65400 + (uid % 1000)`) and match it in both the daemon and the SSH tunnel (`-L 65432:127.0.0.1:<remote-port>`).

### 3. Configure Orca Settings

Open **Orca Settings → Plugins → Virtuoso Bridge** and set:
- **Daemon host**: `127.0.0.1`
- **Daemon port**: `65432` (or your forwarded port)
- **Local screenshot PNG path** *(optional)*: absolute path on the Orca host to a PNG file (`<= 8 MiB`)
- **First / Second local netlist path** *(optional)*: absolute paths on the Orca host (`<= 2 MB` each)

### Security Notes

- Always bind the bridge daemon to `127.0.0.1`, **never** `0.0.0.0`.
- The daemon executes SKILL expressions inside your Virtuoso session; never expose it on untrusted networks.
- `orca-virtuoso-bridge` runs as an Orca `trusted-worker` plugin with `settings:own` capability; install only when you trust the plugin code and daemon endpoint.

---

## Option B: Local End-to-End Testing Without Virtuoso (`scripts/mock-daemon.mjs`)

To verify the Orca sidebar, status bar, offline-to-online recovery, `schCheck`, and PNG screenshot loading without Cadence Virtuoso, run the bundled standalone mock daemon:

```bash
node scripts/mock-daemon.mjs \
  --host 127.0.0.1 \
  --port 65432 \
  --cell analogLib/inv_x1/schematic \
  --check t \
  --screenshot /tmp/virtuoso-mock.png
```

### Recommended Walkthrough

1. **Test initial Offline + PNG preview**:
   - Leave the mock daemon stopped.
   - Generate a sample PNG once or point **Local screenshot PNG path** at `/tmp/virtuoso-mock.png`.
   - Open the **Virtuoso Bridge** sidebar in Orca: status shows `Offline`, while the PNG preview still loads cleanly.
2. **Test Offline → Online transition**:
   - Start `node scripts/mock-daemon.mjs --screenshot /tmp/virtuoso-mock.png`.
   - Click **Refresh** (or wait for the automatic retry; consecutive offline failures increase the delay from 30 seconds to 60, 120, 240, and at most 300 seconds).
   - Status bar switches to `Virtuoso analogLib/inv_x1/schematic` and the panel turns `Online`.
   - Click **Run schCheck** → shows `Passed (schCheck returned t)`.
3. **Test `schCheck` failure and latency**:
   - Stop the daemon (`Ctrl+C`) and restart with:
     ```bash
     node scripts/mock-daemon.mjs --cell mylib/opamp/schematic --check nil --delay-ms 400
     ```
   - Click **Refresh** → cellview updates and `schCheck` resets to `Not run (cellview changed)`.
   - Click **Run schCheck** → shows `Failed (schCheck returned nil); see Virtuoso CIW for details`.
4. **Test Virtuoso crash / restart recovery**:
   - Press `Ctrl+C` to stop the daemon, click **Refresh** → status returns to `Offline` with a connection error diagnostic.
   - Start the daemon again, click **Refresh** → recovers cleanly to `Online` with diagnostics cleared.

### Mock Daemon CLI Options

```text
--host <host>           Bind address (default: 127.0.0.1)
--port <port>           TCP port, 0 for ephemeral (default: 65432)
--cell <lib/cell/view>  Active cellview or NO_CELLVIEW (default: analogLib/inv_x1/schematic)
--check <value>         schCheck result: t, nil, or error:<msg> (default: t)
--delay-ms <ms>         Artificial response delay in milliseconds (default: 0)
--fail <message>        Return a \x15 NAK error for all requests
--screenshot <path>     Generate a valid sample PNG file at <path> on startup
--quiet                 Suppress per-request logs
```

---

## Troubleshooting `Virtuoso offline`

1. **Check the daemon is listening**:
   `nc -zv 127.0.0.1 65432` (or run the Node probe in [docs/protocol.md](./protocol.md#quick-manual-protocol-probe)).
2. **Check the SSH tunnel**: verify `ssh -N -L 65432:127.0.0.1:<remote-port> ...` is still running and matches Orca's **Daemon port**.
3. **Check per-user port mismatch**: some Virtuoso Bridge setups use a non-default port instead of `65432`.
4. **Check Virtuoso CIW responsiveness**: if Virtuoso is blocked in a modal dialog or long simulation, requests can hit the `11 s` total request timeout (`Daemon timed out`) and automatically recover once CIW becomes idle.
5. **Isolate plugin vs. Virtuoso issues**: temporarily stop your SSH tunnel and run `node scripts/mock-daemon.mjs` on the configured port to confirm the Orca plugin connects properly.
