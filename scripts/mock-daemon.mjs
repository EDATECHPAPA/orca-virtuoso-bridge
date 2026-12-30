#!/usr/bin/env node
/**
 * Standalone local mock Virtuoso Bridge daemon for offline development and testing.
 *
 * Implements the exact half-open TCP JSON request + \x02/\x15 framed response protocol
 * spoken by src/worker.ts, plus optional sample PNG generation so developers can test
 * offline-to-online transitions, schCheck, and PNG screenshot loading without Cadence Virtuoso.
 */
import { createServer } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve as resolvePath } from 'node:path'
import { deflateSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

/**
 * Generates a valid RGB PNG image resembling a schematic canvas grid.
 */
export function generateSamplePng({ width = 160, height = 100 } = {}) {
  if (!Number.isInteger(width) || width < 1 || width > 4096 || !Number.isInteger(height) || height < 1 || height > 4096) {
    throw new Error('PNG width and height must be integers between 1 and 4096')
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: Truecolor RGB
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride
    raw[rowStart] = 0 // filter type 0 (None)
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3
      const isBorder = x === 0 || y === 0 || x === width - 1 || y === height - 1
      const isGrid = x % 16 === 0 || y % 16 === 0
      const isWire = y === Math.floor(height / 2) && x >= 12 && x < width - 12
      const isGate =
        x >= Math.floor(width * 0.35) &&
        x <= Math.floor(width * 0.65) &&
        y >= Math.floor(height * 0.28) &&
        y <= Math.floor(height * 0.72)

      if (isBorder) {
        raw[px] = 74
        raw[px + 1] = 222
        raw[px + 2] = 128
      } else if (isGate) {
        raw[px] = 56
        raw[px + 1] = 189
        raw[px + 2] = 248
      } else if (isWire) {
        raw[px] = 250
        raw[px + 1] = 204
        raw[px + 2] = 21
      } else if (isGrid) {
        raw[px] = 36
        raw[px + 1] = 44
        raw[px + 2] = 58
      } else {
        raw[px] = 18
        raw[px + 1] = 22
        raw[px + 2] = 30
      }
    }
  }

  const idat = deflateSync(raw)
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/**
 * Formats a framed protocol response for an incoming SKILL request.
 */
export function evaluateMockSkill(skill, state) {
  if (state.error) {
    return `\x15${state.error}`
  }
  const hasCell = Boolean(state.cell) && state.cell !== 'NO_CELLVIEW'
  if (skill.includes('schCheck')) {
    if (!hasCell) return '\x15No active cellview'
    if (typeof state.checkResult === 'string' && state.checkResult.startsWith('error:')) {
      return `\x15${state.checkResult.slice('error:'.length).trim() || 'schCheck failed'}`
    }
    return `\x02"${state.cell}|${state.checkResult}"`
  }
  if (skill.includes('geGetEditCellView')) {
    return hasCell ? `\x02"${state.cell}"` : '\x02"NO_CELLVIEW"'
  }
  return `\x02${state.defaultResponse}`
}

/**
 * Starts a local TCP mock Virtuoso Bridge daemon implementing the \x02/\x15 protocol.
 */
export async function createMockDaemon(options = {}) {
  const host = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? 65432
  const maxRequestBytes = options.maxRequestBytes ?? 1024 * 1024
  const quiet = options.quiet ?? false
  const logger = options.logger ?? console.log
  const onRequest = options.onRequest

  const state = {
    cell: options.cell ?? 'analogLib/inv_x1/schematic',
    checkResult: options.checkResult ?? 't',
    delayMs: options.delayMs ?? 0,
    error: options.error ?? '',
    defaultResponse: options.defaultResponse ?? '"t"',
    requests: 0,
    activeConnections: 0,
    maxConcurrent: 0
  }

  const sockets = new Set()
  const timers = new Set()

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket)
    state.activeConnections++
    state.maxConcurrent = Math.max(state.maxConcurrent, state.activeConnections)

    const chunks = []
    let size = 0
    let aborted = false
    let closed = false

    const cleanupConnection = () => {
      if (closed) return
      closed = true
      state.activeConnections = Math.max(0, state.activeConnections - 1)
      sockets.delete(socket)
    }

    socket.on('error', () => {
      cleanupConnection()
    })

    socket.on('close', () => {
      cleanupConnection()
    })

    socket.on('data', (chunk) => {
      if (aborted) return
      size += chunk.length
      if (size > maxRequestBytes) {
        aborted = true
        socket.end('\x15Request too large')
        return
      }
      chunks.push(chunk)
    })

    socket.on('end', () => {
      if (aborted) return
      state.requests++
      const raw = Buffer.concat(chunks).toString('utf8')
      let payload
      try {
        payload = JSON.parse(raw)
      } catch {
        socket.end('\x15Invalid request JSON')
        return
      }

      if (!payload || typeof payload.skill !== 'string') {
        socket.end('\x15Missing "skill" string in request')
        return
      }

      const sendReply = () => {
        if (socket.destroyed || socket.writableEnded) return
        const custom = onRequest ? onRequest(payload, { ...state }) : undefined
        const response = custom !== undefined && custom !== null ? custom : evaluateMockSkill(payload.skill, state)
        if (!quiet) {
          const preview = payload.skill.replace(/\s+/g, ' ').slice(0, 72)
          const marker = response[0] === '\x02' ? 'STX(\\x02)' : response[0] === '\x15' ? 'NAK(\\x15)' : 'RAW'
          logger(`[mock-daemon] #${state.requests} ${marker} <- ${preview}`)
        }
        socket.end(response)
      }

      if (state.delayMs > 0) {
        const timer = setTimeout(() => {
          timers.delete(timer)
          sendReply()
        }, state.delayMs)
        timers.add(timer)
        socket.once('close', () => {
          clearTimeout(timer)
          timers.delete(timer)
        })
      } else {
        sendReply()
      }
    })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(requestedPort, host, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  const boundPort = typeof address === 'object' && address ? address.port : requestedPort

  return {
    server,
    host,
    port: boundPort,
    endpoint: `${host}:${boundPort}`,
    getState() {
      return { ...state }
    },
    setCell(nextCell) {
      state.cell = nextCell
    },
    setCheckResult(nextResult) {
      state.checkResult = nextResult
    },
    setDelayMs(ms) {
      state.delayMs = ms
    },
    setError(message) {
      state.error = message
    },
    async writeScreenshot(filePath, dims) {
      const absPath = resolvePath(filePath)
      await mkdir(dirname(absPath), { recursive: true })
      const png = generateSamplePng(dims)
      await writeFile(absPath, png)
      return { path: absPath, bytes: png.length }
    },
    async close() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }
}

export function parseCliArgs(argv) {
  const opts = {
    host: '127.0.0.1',
    port: 65432,
    cell: 'analogLib/inv_x1/schematic',
    checkResult: 't',
    delayMs: 0,
    error: '',
    screenshot: '',
    quiet: false,
    help: false
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++i]
    }
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true
        break
      case '--host':
        opts.host = next()
        break
      case '--port': {
        const parsed = Number(next())
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error('--port must be an integer between 0 and 65535')
        }
        opts.port = parsed
        break
      }
      case '--cell':
        opts.cell = next()
        break
      case '--check':
        opts.checkResult = next()
        break
      case '--delay-ms': {
        const parsed = Number(next())
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error('--delay-ms must be a non-negative number')
        }
        opts.delayMs = parsed
        break
      }
      case '--fail':
        opts.error = next()
        break
      case '--screenshot':
        opts.screenshot = next()
        break
      case '--quiet':
        opts.quiet = true
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }

  return opts
}

const HELP_TEXT = `Usage: node scripts/mock-daemon.mjs [options]

Standalone local mock Virtuoso Bridge TCP daemon for testing Orca Virtuoso Bridge
without a Cadence Virtuoso installation.

Options:
  --host <host>           Bind address (default: 127.0.0.1)
  --port <port>           TCP port, 0 for ephemeral (default: 65432)
  --cell <lib/cell/view>  Active cellview or NO_CELLVIEW (default: analogLib/inv_x1/schematic)
  --check <value>         schCheck result: t, nil, or error:<msg> (default: t)
  --delay-ms <ms>         Artificial response delay in milliseconds (default: 0)
  --fail <message>        Return a \\x15 NAK error for all requests
  --screenshot <path>     Generate a valid sample PNG file at <path> on startup
  --quiet                 Suppress per-request logs
  -h, --help              Show this help message

Examples:
  node scripts/mock-daemon.mjs
  node scripts/mock-daemon.mjs --port 65432 --cell mylib/amp/schematic --screenshot /tmp/virtuoso-mock.png
  node scripts/mock-daemon.mjs --check nil --delay-ms 500
`

async function main() {
  let opts
  try {
    opts = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`)
    console.error('Run with --help for usage.')
    process.exit(1)
  }

  if (opts.help) {
    console.log(HELP_TEXT)
    return
  }

  const daemon = await createMockDaemon(opts)
  let screenshotInfo = null
  if (opts.screenshot) {
    screenshotInfo = await daemon.writeScreenshot(opts.screenshot)
  }

  if (!opts.quiet) {
    console.log(`Mock Virtuoso Bridge daemon listening on ${daemon.endpoint}`)
    console.log(`  Active cellview : ${opts.cell}`)
    console.log(`  schCheck result : ${opts.checkResult}`)
    if (opts.delayMs > 0) console.log(`  Response delay  : ${opts.delayMs} ms`)
    if (opts.error) console.log(`  Forced NAK error: ${opts.error}`)
    if (screenshotInfo) {
      console.log(`  Sample PNG      : ${screenshotInfo.path} (${screenshotInfo.bytes} bytes)`)
    }
    console.log('Configure Orca Settings -> Plugins -> Virtuoso Bridge to connect.')
    console.log('Press Ctrl+C to stop (simulates Virtuoso going offline).')
  }

  const shutdown = async () => {
    await daemon.close()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) {
  void main()
}
