# Virtuoso Bridge TCP Socket Protocol (`\x02` / `\x15`)

`orca-virtuoso-bridge` communicates with a local Virtuoso Bridge daemon (or SSH-tunneled remote daemon) over a plain TCP socket. No HTTP server or REST API is required.

## Transport & Framing

| Property | Value |
| --- | --- |
| Transport | Raw TCP (`allowHalfOpen: true`) |
| Default endpoint | `127.0.0.1:65432` (configurable in Orca Settings) |
| Request framing | Single UTF-8 JSON object, followed by client write-side half-close (`FIN`) |
| Response framing | 1-byte ASCII control marker (`0x02` or `0x15`) + UTF-8 payload, followed by server close (`FIN`) |
| Max response size | `1 MiB` (`1,048,576` bytes) |
| Default timeouts | `10 s` requested in JSON payload (`timeout: 10`); `11 s` (`11,000 ms`) total client deadline including queue wait |

### Request Format

For each SKILL evaluation, the worker opens a TCP connection to `(host, port)`, writes a JSON payload, and half-closes its write stream (`socket.end(...)`):

```json
{"skill":"<SKILL expression>","timeout":10}
```

- `skill` (`string`, required): The SKILL expression to evaluate in Virtuoso CIW.
- `timeout` (`number`, seconds): Suggested execution timeout for the daemon.

The daemon reads until client EOF (`FIN`), executes the SKILL expression, writes the framed response, and closes the TCP connection.

### Response Markers

The first byte of the response determines success or failure:

| Leading Byte | Hex | ASCII Name | Meaning | Worker Handling |
| --- | --- | --- | --- | --- |
| `\x02` | `0x02` | `STX` (Start of Text) | Success | Remaining bytes are decoded as UTF-8 (`fatal: false` for legacy Virtuoso bytes) and `.trim()`med. |
| `\x15` | `0x15` | `NAK` (Negative Acknowledge) | Error | Remaining bytes are thrown as an error (falls back to `"Daemon error"` if empty). |
| *(empty)* | — | — | Empty response | Rejects with `"Empty daemon response"`. |
| *(other)* | — | — | Protocol mismatch | Rejects with `"Unexpected daemon response marker"`. |

If the daemon closes or resets the socket before sending a complete response, or exceeds the socket deadline, the worker rejects the in-flight request (`"Daemon timed out"` / `"Daemon closed connection unexpectedly"` / socket error), destroys the socket, and lets the next queued request reconnect cleanly.

## Built-in SKILL Requests

### 1. Active Cellview Probe (`bridge.refresh` & Adaptive Polling)

```lisp
let((c) c=geGetEditCellView() if(c then sprintf(nil "%s/%s/%s" c~>libName c~>cellName c~>viewName) else "NO_CELLVIEW"))
```

- **Online with open cellview**: daemon returns `\x02"mylib/mycell/schematic"` (surrounding double quotes are stripped).
- **Online with no open cellview**: daemon returns `\x02"NO_CELLVIEW"` (displayed as `No active cellview`).
- **Daemon unreachable / error**: status transitions to `Offline`, cellview resets to `Unavailable`, and the error is shown in the panel diagnostic area.

### 2. Schematic Check (`bridge.check` / Run schCheck)

```lisp
let((c r) c=geGetEditCellView() if(c then r=schCheck(c) sprintf(nil "%s/%s/%s|%L" c~>libName c~>cellName c~>viewName r) else error("No active cellview")))
```

- **Pass**: `\x02"mylib/mycell/schematic|t"` → `Passed (schCheck returned t)`
- **Fail**: `\x02"mylib/mycell/schematic|nil"` → `Failed (schCheck returned nil); see Virtuoso CIW for details`
- **Other SKILL value**: `\x02"mylib/mycell/schematic|<val>"` → `Result: <val>`
- **No active cellview / SKILL error**: `\x15No active cellview` → `Error: No active cellview`

## Concurrency, Coalescing & Reconnect Hardening

- **Per-endpoint FIFO serialization**: All SKILL requests targeting the same `(host, port)` are serialized in a FIFO queue so single-threaded Virtuoso CIW sessions never receive overlapping SKILL evaluations.
- **Error & timeout isolation**: A failed, reset, or timed-out request settles immediately, closes its socket, and never blocks or deadlocks subsequent queued calls.
- **Refresh coalescing**: Concurrent `bridge.refresh` triggers share a single in-flight probe.
- **Stale check protection**: Each cellview change or offline transition bumps an internal `cellGeneration`; any late `schCheck` response from an older cellview is discarded.

## Local File Bounds (Screenshot & Netlists)

- **Screenshot preview (`screenshot` setting)**:
  - Must be an absolute path to a regular local file on the Orca host (never a relative path, directory, or URL).
  - Bounded to **8 MiB** (`8,388,608` bytes).
  - Validated against the 8-byte PNG signature (`89 50 4E 47 0D 0A 1A 0A`).
  - Transferred from worker to panel in **256 KiB** (`262,144` base64-character) chunks via `bridge.image`.
  - Works even when the Virtuoso daemon is offline.
- **Netlist comparison (`netlistA`, `netlistB` settings)**:
  - Both must be absolute local paths to regular UTF-8 files, each bounded to **2,000,000 bytes**.
  - Normalizes `\r\n` to `\n` and performs a strict text comparison (not LVS / electrical equivalence).

## Quick Manual Protocol Probe

You can test any local or tunneled Virtuoso Bridge daemon (or `scripts/mock-daemon.mjs`) directly with Node.js:

```bash
node -e '
const net = require("node:net");
const s = net.createConnection({ host: "127.0.0.1", port: 65432, allowHalfOpen: true });
const chunks = [];
s.on("connect", () => s.end(JSON.stringify({ skill: "1+1", timeout: 10 })));
s.on("data", c => chunks.push(c));
s.on("end", () => {
  const buf = Buffer.concat(chunks);
  console.log("marker=0x" + buf[0].toString(16), "payload=" + buf.subarray(1).toString("utf8"));
});
'
```
