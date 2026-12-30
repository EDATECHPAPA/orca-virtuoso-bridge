# Virtuoso Bridge panel for Orca

Monitor a Virtuoso Bridge daemon from Orca's status bar and sidebar. The plugin runs a trusted Node worker on the Orca host; install only if you trust its code and the configured daemon. It needs Orca 1.4.248 or newer.

## Setup

1. Start Virtuoso Bridge Lite and its RAMIC daemon in Virtuoso as described by that project's setup instructions. If Virtuoso runs remotely, establish its SSH tunnel so the daemon is reachable from the machine running Orca. The daemon accepts SKILL commands and should not be exposed to untrusted networks.
2. Install this repository as an Orca plugin and approve the trusted worker and its own-settings access when prompted.
3. In Orca Settings → Plugins → Virtuoso Bridge, set **Daemon host** and **Daemon port** to the local daemon or tunnel endpoint. Defaults are `127.0.0.1:65432`; the bridge may use a different per-user port, so check its configuration.
4. Open **Virtuoso Bridge** in the right sidebar. The worker refreshes every 30 seconds; use **Refresh** for an immediate update. The status bar shows the active library, cell and view or an offline indication.

## Actions and output

**Run schCheck** executes `schCheck` on the current edit cellview. Its return value is shown in the panel; consult the Virtuoso CIW for detailed warnings and errors. The operation can modify schematic check state.

To preview a screenshot already captured and downloaded by Virtuoso Bridge Lite, set **Local screenshot PNG path** to its absolute path on the Orca host. The worker reads PNG files up to 8 MiB. Refresh to reload it. The path is never interpreted as a URL.

For **Compare local netlists**, set both local netlist paths in settings. The action compares their text after normalizing line endings, reporting whether the files match. It does not generate netlists or establish electrical equivalence; export the desired files with Virtuoso Bridge Lite first. Each file is limited to 2 MB.

Offline connections, missing active cellviews, invalid screenshot files, and operation errors appear in the panel. A successful TCP connection uses the bridge's JSON `skill`/`timeout` request and marker-prefixed response protocol. No HTTP endpoint is required.

## Development

Run `orca plugin validate . --json`, `orca plugin check . --json`, and `orca plugin test . --json`. Tests use a local mock TCP server; a real Virtuoso installation is needed for an end-to-end check of SKILL execution and screenshots.
