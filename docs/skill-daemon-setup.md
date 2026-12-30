# SKILL Daemon Setup & Local Testing Guide

This guide covers:
1. Connecting `orca-virtuoso-bridge` to a real Cadence Virtuoso CIW session (local or remote over SSH).
2. Implementing or adapting a SKILL IPC bridge daemon speaking the `\x02`/`\x15` protocol.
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

If you already use **Virtuoso Bridge Lite** (RAMIC daemon), start it in your Virtuoso CIW per that project's instructions and note its listening TCP port (default `65432`, or a per-user port on shared Linux EDA servers).

If you are deploying your own lightweight bridge inside a Cadence Virtuoso environment, the daemon needs two small pieces:

#### (a) Virtuoso SKILL side (`bridge_init.il`)

Load this in your Virtuoso CIW (or `.cdsinit`) to spawn a local bridge helper process and evaluate incoming SKILL expressions safely with `errsetstring`:

```lisp
;; Minimal reference SKILL IPC loop for Virtuoso CIW.
;; Expects the helper process to send one single-line SKILL expression per request
;; and replies on stdout with:
;;   OK:<result>\n   or   ERR:<message>\n
procedure(orcaBridgeDataHandler(cid data)
  let((trimmed res msg)
    trimmed = pcreReplace(pcreCompile("[\\r\\n]+$") data "" 0)
    when(strlen(trimmed) > 0
      res = errsetstring(trimmed t)
      if(res then
        ipcWriteProcess(cid sprintf(nil "OK:%L\n" car(res)))
      else
        msg = if(errset.errset sprintf(nil "%L" errset.errset) "SKILL evaluation error")
        ipcWriteProcess(cid sprintf(nil "ERR:%s\n" msg))
      )
    )
  )
)

procedure(orcaBridgeStart(@optional (port 65432))
  ipcBeginProcess(
    sprintf(nil "python3 /path/to/virtuoso_bridge_daemon.py --host 127.0.0.1 --port %d" port)
    ""
    'orcaBridgeDataHandler
    nil
    nil
    "/tmp/orca-virtuoso-bridge.log"
  )
)
```

#### (b) Local TCP Bridge Contract (`virtuoso_bridge_daemon.py`)

The child process launched by `ipcBeginProcess`:
1. Listens on `127.0.0.1:<port>` (loopback only!).
2. Accepts one TCP connection at a time (serialized to match Virtuoso CIW's single-threaded evaluator).
3. Reads until client EOF (`FIN`), parses JSON `{"skill": "...", "timeout": 10}`.
4. Writes the single-line SKILL expression to `stdout` (which Virtuoso delivers to `orcaBridgeDataHandler`), then reads the `OK:...` or `ERR:...` reply from `stdin` within `timeout` seconds.
5. Sends `\x02<result>` on `OK:` or `\x15<error>` on `ERR:` / timeout, then closes the client TCP socket (`FIN`).

See [docs/protocol.md](./protocol.md) for the exact wire format and SKILL queries sent by Orca.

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
   - Click **Refresh** (or wait up to 30 seconds for the automatic poll).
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
4. **Check Virtuoso CIW responsiveness**: if Virtuoso is blocked in a modal dialog or long simulation, requests will hit the `11 s` socket timeout (`Daemon timed out`) and automatically recover once CIW becomes idle.
5. **Isolate plugin vs. Virtuoso issues**: temporarily stop your SSH tunnel and run `node scripts/mock-daemon.mjs` on the configured port to confirm the Orca plugin connects properly.
