import { createConnection, type Socket } from 'node:net'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { State } from './protocol'

export const MAX_RESPONSE_BYTES = 1024 * 1024
export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024
export const MAX_NETLIST_BYTES = 2_000_000
export const IMAGE_CHUNK_CHARS = 256 * 1024
export const DEFAULT_SOCKET_TIMEOUT_MS = 11000
export const DEFAULT_DAEMON_TIMEOUT_SEC = 10

export type SendSkillOptions = {
  timeoutMs?: number
  daemonTimeoutSec?: number
}

export function parseResponse(raw: string): string {
  if (!raw) throw new Error('Empty daemon response')
  if (raw[0] === '\x15') throw new Error(raw.slice(1) || 'Daemon error')
  if (raw[0] !== '\x02') throw new Error('Unexpected daemon response marker')
  return raw.slice(1).trim()
}
const sockets = new Set<Socket>()
const queues = new Map<string, Promise<unknown>>()
let socketEpoch = 0
export function sendSkill(host: string, port: number, skill: string, options?: SendSkillOptions): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new Error('Invalid socket timeout'))
  const key = JSON.stringify([host, port])
  const epoch = socketEpoch
  const deadline = Date.now() + timeoutMs
  let expired = false
  let timer: ReturnType<typeof setTimeout>
  const previous = queues.get(key) || Promise.resolve()
  const operation = previous.catch(() => {}).then(() => {
    if (epoch !== socketEpoch) throw new Error('Worker deactivated')
    const remaining = deadline - Date.now()
    if (expired || remaining <= 0) throw new Error('Daemon timed out')
    return sendNow(host, port, skill, { ...options, timeoutMs: remaining })
  })
  // Keep the serialization chain until the operation has actually finished.
  queues.set(key, operation)
  void operation.finally(() => { if (queues.get(key) === operation) queues.delete(key) }).catch(() => {})
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(new Error('Daemon timed out')) }, timeoutMs)
  })
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer))
}
function sendNow(host: string, port: number, skill: string, options?: SendSkillOptions): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS
  const daemonTimeoutSec = options?.daemonTimeoutSec ?? DEFAULT_DAEMON_TIMEOUT_SEC
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new Error('Invalid socket timeout'))
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port, allowHalfOpen: true })
    sockets.add(socket)
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    let remoteEnded = false
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      sockets.delete(socket)
      finish()
    }
    const deadline = setTimeout(() => {
      const err = new Error('Daemon timed out')
      settle(() => reject(err))
      socket.destroy()
    }, timeoutMs)
    socket.on('connect', () => {
      if (!settled && !socket.destroyed) {
        socket.end(JSON.stringify({ skill, timeout: daemonTimeoutSec }))
      }
    })
    socket.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_RESPONSE_BYTES) {
        const err = new Error('Response too large')
        settle(() => reject(err))
        socket.destroy()
      } else {
        chunks.push(chunk)
      }
    })
    socket.on('error', (err) => {
      settle(() => reject(err))
    })
    socket.on('end', () => {
      remoteEnded = true
    })
    socket.on('close', (hadError) => {
      if (settled) return
      if (hadError || !remoteEnded) {
        settle(() => reject(new Error('Daemon closed connection unexpectedly')))
        return
      }
      try {
        const decoded = parseResponse(new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks)))
        settle(() => resolve(decoded))
      } catch (e) {
        settle(() => reject(e))
      }
    })
  })
}
async function readBounded(path: string, limit: number): Promise<Buffer> {
  if (!isAbsolute(path)) throw new Error('Configure an absolute local file path')
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > limit) throw new Error(`Expected a regular file no larger than ${limit} bytes`)
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new Error('File changed while reading')
    return bytes.subarray(0, offset)
  } finally { await file.close() }
}
export async function screenshot(path: string): Promise<string> {
  if (!path) return ''
  const bytes = await readBounded(path, MAX_SCREENSHOT_BYTES)
  if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error('Screenshot is not a PNG')
  return bytes.toString('base64')
}
function errorText(e: unknown): string { return (e instanceof Error ? e.message : String(e)).replace(/^(?:Error:\s*)+/, '') }
export function parseCheck(output: string): string {
  return output === 't' ? 'Passed (schCheck returned t)' : output === 'nil' ? 'Failed (schCheck returned nil); see Virtuoso CIW for details' : `Result: ${output}`
}
export function compare(a: string, b: string): string {
  return a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n') ? 'Files match (text comparison).' : 'Files differ (text comparison; not an electrical equivalence check).'
}
export function createRefreshScheduler(refresh: () => Promise<State>, timers = { set: setTimeout, clear: clearTimeout }) {
  let delay = 30000
  let timer: ReturnType<typeof setTimeout> | undefined
  let active = true
  let generation = 0
  async function run(manual = false) {
    if (!active) return
    if (manual) delay = 30000
    if (timer !== undefined) timers.clear(timer)
    timer = undefined
    const current = ++generation
    try {
      const state = await refresh()
      if (!active || current !== generation) return
      if (state.status === 'Online') delay = 30000
      const nextDelay = delay
      if (state.status === 'Offline') delay = Math.min(delay * 2, 300000)
      timer = timers.set(() => { void run() }, nextDelay)
    } catch {
      if (!active || current !== generation) return
      const nextDelay = delay
      delay = Math.min(delay * 2, 300000)
      timer = timers.set(() => { void run() }, nextDelay)
    }
  }
  return { run, stop: () => { active = false; generation++; if (timer !== undefined) timers.clear(timer) } }
}
let stop: (() => void) | undefined
export function deactivate() {
  socketEpoch++
  stop?.()
  stop = undefined
  for (const socket of Array.from(sockets)) socket.destroy(new Error('Worker deactivated'))
  sockets.clear()
}
export default function activate(orca: OrcaWorkerApi): void {
  deactivate()
  let active = true
  let image = ''
  let imageVersion = 0
  let revision = 0
  let cellGeneration = 0
  const snapshot = () => ({ ...state, revision: ++revision })
  let refreshFlight: Promise<State> | undefined
  let state: State = { status: 'Offline', endpoint: '', cell: 'Unavailable', diagnostic: '', check: 'Not run', comparison: 'Not run', screenshot: '' }
  async function doRefresh(): Promise<State> {
    try {
      const settings = await orca.settings.get()
      const host = settings.host === undefined ? '127.0.0.1' : settings.host
      const port = settings.port === undefined ? 65432 : settings.port
      if (typeof host !== 'string' || !host.trim() || /[\s/\\]/.test(host) || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid daemon host or port in settings')
      state.endpoint = `${host}:${port}`; state.diagnostic = ''
      const output = await sendSkill(host, port, 'let((c) c=geGetEditCellView() if(c then sprintf(nil "%s/%s/%s" c~>libName c~>cellName c~>viewName) else "NO_CELLVIEW"))')
      state.status = 'Online'
      const cell = output.replace(/^"|"$/g, '') === 'NO_CELLVIEW' ? 'No active cellview' : output.replace(/^"|"$/g, '').slice(0, 4096)
      if (cell !== state.cell) { cellGeneration++; state.check = 'Not run (cellview changed)' }
      state.cell = cell
    } catch (e) {
      if (state.status !== 'Offline' || state.cell !== 'Unavailable') cellGeneration++
      state.status = 'Offline'; state.cell = 'Unavailable'; state.check = 'Not run (cellview changed)'; state.diagnostic = errorText(e).slice(0, 4096)
    }
    try {
      const settings = await orca.settings.get()
      if (typeof settings.screenshot === 'string' && settings.screenshot) {
        try { const next = await screenshot(settings.screenshot); if (next !== image) { image = next; state.screenshot = `${++imageVersion}:${image.length}` } } catch (e) { state.diagnostic = [state.diagnostic, `Screenshot: ${errorText(e)}`].filter(Boolean).join('; ').slice(0, 4096) }
      } else if (image) { image = ''; state.screenshot = '' }
    } catch (e) { state.diagnostic = [state.diagnostic, `Screenshot: ${errorText(e)}`].filter(Boolean).join('; ').slice(0, 4096) }
    if (!active) return state
    await orca.host.call('statusBar.update', { id: 'bridge', text: (state.status === 'Online' ? `Virtuoso ${state.cell}` : 'Virtuoso offline').slice(0,64), tone: state.status === 'Online' ? 'success' : 'warning', tooltip: `${state.endpoint} ${state.diagnostic}`.slice(0,256) }).catch(() => {})
    if (active) orca.panels.post('bridge.changed', snapshot())
    return snapshot()
  }
  function refresh(): Promise<State> {
    if (!refreshFlight) refreshFlight = doRefresh().finally(() => { refreshFlight = undefined })
    return refreshFlight
  }
  const scheduler = createRefreshScheduler(refresh)
  orca.panels.handle('bridge.refresh', async () => { void scheduler.run(true); return refresh() })
  orca.panels.handle('bridge.image', (input) => {
    const offset = (input as { offset?: unknown })?.offset
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > image.length) throw new Error('Invalid screenshot offset')
    return { data: image.slice(offset, offset + IMAGE_CHUNK_CHARS), total: image.length, version: state.screenshot }
  })
  orca.panels.handle('bridge.check', async () => {
    const generation = cellGeneration
    try {
      const s = await orca.settings.get(); const host = s.host === undefined ? '127.0.0.1' : s.host; const port = s.port === undefined ? 65432 : s.port
      if (typeof host !== 'string' || !host.trim() || /[\s/\\]/.test(host) || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid daemon host or port in settings')
      const output = await sendSkill(host, port, 'let((c r) c=geGetEditCellView() if(c then r=schCheck(c) sprintf(nil "%s/%s/%s|%L" c~>libName c~>cellName c~>viewName r) else error("No active cellview")))')
      const value = output.replace(/^"|"$/g, '')
      const split = value.lastIndexOf('|')
      if (split < 0) throw new Error('Invalid schCheck response')
      const cell = value.slice(0, split)
      if (generation === cellGeneration && state.status === 'Online' && state.cell === cell) { state.check = parseCheck(value.slice(split + 1)).slice(0, 4096) }
    } catch (e) { if (generation === cellGeneration) state.check = `Error: ${errorText(e)}`.slice(0, 4096) }
    return snapshot()
  })
  orca.panels.handle('bridge.compare', async () => {
    try {
      const s = await orca.settings.get(); const paths = [String(s.netlistA || ''), String(s.netlistB || '')]
      if (paths.some(p => !p)) throw new Error('Configure both local netlist paths in Settings')
      const [a,b] = await Promise.all(paths.map(async p => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readBounded(p, MAX_NETLIST_BYTES)))); state.comparison = compare(a,b)
    } catch (e) { state.comparison = `Error: ${errorText(e)}`.slice(0, 4096) }
    return snapshot()
  })
  void scheduler.run()
  stop = () => { active = false; scheduler.stop() }
}
