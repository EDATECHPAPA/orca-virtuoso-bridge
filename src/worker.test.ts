import { assert, test } from 'orca/testing'
import { parseResponse, parseCheck, compare, screenshot } from './worker'
test('parses daemon markers and rejects errors', () => {
  assert.equal(parseResponse('\x02t'), 't')
  assert.throws(() => parseResponse('\x15bad'))
  assert.throws(() => parseResponse(''))
  assert.throws(() => parseResponse('partial'))
})
test('compares netlist text without claiming electrical equivalence', () => {
  assert.ok(compare('a\r\n', 'a\n').includes('match'))
  assert.ok(compare('a', 'b').includes('differ'))
})
test('rejects a missing screenshot', async () => { await assert.rejects(screenshot('/not/a/real/screenshot.png')) })

import { createServer } from 'node:net'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sendSkill } from './worker'
test('sends the bridge TCP JSON protocol and receives an online result', async () => {
  let request = ''
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on('data', chunk => { request += chunk })
    socket.on('end', () => socket.end('\x02"lib/cell/schematic"'))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as {port: number}).port
    assert.equal(await sendSkill('127.0.0.1', port, '1+1'), '"lib/cell/schematic"')
    assert.deepEqual(JSON.parse(request), { skill: '1+1', timeout: 10 })
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})
test('accepts PNG screenshots and rejects invalid content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-bridge-test-'))
  try {
    const path = join(dir, 'shot.png')
    await writeFile(path, Buffer.from([137,80,78,71,13,10,26,10]))
    assert.ok((await screenshot(path)) === Buffer.from([137,80,78,71,13,10,26,10]).toString('base64'))
    await writeFile(path, 'not png')
    await assert.rejects(screenshot(path))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

import { mockHost, mountWorker } from 'orca/testing'
import * as workerModule from './worker'
test('worker reports online cellview and schCheck failure from mock daemon', async () => {
  const server = createServer({ allowHalfOpen: true }, socket => {
    let raw = ''
    socket.on('data', c => { raw += c })
    socket.on('end', () => socket.end(JSON.parse(raw).skill.includes('schCheck') ? '\x02lib/cell/schematic|nil' : '\x02"lib/cell/schematic"'))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const host = mockHost({ capabilities: ['settings:own'], settings: { host: '127.0.0.1', port: (server.address() as {port: number}).port } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const online = await worker.request('bridge.refresh')
    assert.equal(online.status, 'Online')
    assert.equal(online.cell, 'lib/cell/schematic')
    const checked = await worker.request('bridge.check')
    assert.ok(checked.check.includes('Failed'))
  } finally { await worker.deactivate(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
test('worker reports an unreachable daemon without rejecting', async () => {
  const host = mockHost({ capabilities: ['settings:own'], settings: { host: '127.0.0.1', port: 1 } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const result = await worker.request('bridge.refresh')
    assert.equal(result.status, 'Offline')
    assert.ok(result.diagnostic)
  } finally { await worker.deactivate() }
})

test('interprets schCheck return values', () => {
  assert.ok(parseCheck('t').includes('Passed'))
  assert.ok(parseCheck('nil').includes('Failed'))
  assert.equal(parseCheck('unexpected'), 'Result: unexpected')
})

test('reassembles split UTF-8 and does not mistake success text for a timeout', async () => {
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.resume()
    socket.on('end', () => {
      const bytes = Buffer.from('\x02库/TimeoutError/schematic')
      socket.write(bytes.subarray(0, 2))
      setTimeout(() => socket.end(bytes.subarray(2)), 5)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try { assert.equal(await sendSkill('127.0.0.1', (server.address() as {port:number}).port, '1'), '库/TimeoutError/schematic') }
  finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})
test('accepts screenshots above the old 120 KB limit and rejects excessive files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-bridge-size-'))
  try {
    const path = join(dir, 'shot.png')
    const bytes = Buffer.alloc(200000); Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes)
    await writeFile(path, bytes); assert.equal((await screenshot(path)).length, bytes.toString('base64').length)
    await writeFile(path, Buffer.alloc(8 * 1024 * 1024 + 1)); await assert.rejects(screenshot(path))
  } finally { await rm(dir, { recursive: true, force: true }) }
})
test('coalesces overlapping refreshes and transfers a large screenshot in bounded chunks', async () => {
  let calls = 0
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.resume()
    socket.on('end', () => { calls++; setTimeout(() => socket.end('\x02"lib/cell/schematic"'), 20) })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const dir = await mkdtemp(join(tmpdir(), 'orca-bridge-chunks-'))
  const path = join(dir, 'shot.png')
  const bytes = Buffer.alloc(300000, 42); Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes)
  await writeFile(path, bytes)
  const host = mockHost({ capabilities: ['settings:own'], settings: { host: '127.0.0.1', port: (server.address() as {port: number}).port, screenshot: path } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const [a,b] = await Promise.all([worker.request('bridge.refresh'), worker.request('bridge.refresh')])
    assert.equal(calls, 1); assert.equal(a.screenshot, b.screenshot)
    const first = await worker.request('bridge.image', { offset: 0 })
    const second = await worker.request('bridge.image', { offset: first.data.length })
    assert.equal(first.version, a.screenshot)
    assert.equal(first.data + second.data, bytes.toString('base64'))
    assert.ok(first.data.length <= 256 * 1024)
    await assert.rejects(worker.request('bridge.image', { offset: -1 }))
  } finally { await worker.deactivate(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }) }
})

test('keeps unchanged screenshots during refresh and previews them offline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-offline-'))
  const path = join(dir, 'shot.png')
  const png = Buffer.from([137,80,78,71,13,10,26,10,1])
  await writeFile(path, png)
  const host = mockHost({ capabilities: ['settings:own'], settings: { host: '127.0.0.1', port: 1, screenshot: path } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const first = await worker.request('bridge.refresh')
    assert.equal(first.status, 'Offline'); assert.ok(first.screenshot)
    const pending = worker.request('bridge.refresh')
    assert.equal((await worker.request('bridge.image', { offset: 0 })).version, first.screenshot)
    assert.equal((await pending).screenshot, first.screenshot)
    assert.equal((await worker.request('bridge.image', { offset: 0 })).data, png.toString('base64'))
  } finally { await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

test('serializes slow refresh and check and resets check when the cell changes', async () => {
  let cell = 'lib/one/schematic'; let concurrent = 0; let max = 0; let slow = false
  const server = createServer({ allowHalfOpen: true }, socket => {
    concurrent++; max = Math.max(max, concurrent); let raw = ''
    socket.on('data', c => { raw += c })
    socket.on('end', () => setTimeout(() => { concurrent--; socket.end(JSON.parse(raw).skill.includes('schCheck') ? `\x02${cell}|t` : `\x02${cell}`) }, slow ? 4000 : 1))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const host = mockHost({ capabilities: ['settings:own'], settings: { host: '127.0.0.1', port: (server.address() as {port:number}).port } })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('bridge.refresh'); slow = true
    const [refreshed, checked] = await Promise.all([worker.request('bridge.refresh'), worker.request('bridge.check')])
    assert.equal(refreshed.status, 'Online'); assert.ok(checked.check.includes('Passed')); assert.equal(max, 1)
    slow = false; cell = 'lib/two/schematic'
    assert.equal((await worker.request('bridge.refresh')).check, 'Not run (cellview changed)')
  } finally { await worker.deactivate(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('decodes legacy response bytes without failing', async () => {
  const server = createServer({ allowHalfOpen: true }, socket => { socket.resume(); socket.on('end', () => socket.end(Buffer.from([2, 0xff, 65]))) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try { assert.equal(await sendSkill('127.0.0.1', (server.address() as {port:number}).port, '1'), '\ufffdA') }
  finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('deactivation closes active sockets and cancels queued requests', async () => {
  let connected!: () => void
  const ready = new Promise<void>(resolve => { connected = resolve })
  let peer: import('node:net').Socket | undefined
  const server = createServer({ allowHalfOpen: true }, socket => { peer = socket; socket.resume(); socket.on('end', connected) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as {port:number}).port
  try {
    const first = sendSkill('127.0.0.1', port, '1'); const second = sendSkill('127.0.0.1', port, '2')
    const checks = Promise.all([assert.rejects(first), assert.rejects(second)])
    await ready; workerModule.deactivate(); await checks
  } finally { peer?.destroy(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('formats check and comparison errors without duplicate prefixes', async () => {
  const server = createServer({ allowHalfOpen: true }, socket => { let raw = ''; socket.on('data', c => { raw += c }); socket.on('end', () => socket.end(JSON.parse(raw).skill.includes('schCheck') ? '\x15Error: bad check' : '\x02lib/cell/view')) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const host = mockHost({ capabilities: ['settings:own'], settings: { host: '127.0.0.1', port: (server.address() as {port:number}).port } })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('bridge.refresh')
    assert.equal((await worker.request('bridge.check')).check, 'Error: bad check')
    assert.equal((await worker.request('bridge.compare')).comparison, 'Error: Configure both local netlist paths in Settings')
  } finally { await worker.deactivate(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
test('panel ignores late responses, retains the preview while loading, and disables action buttons', async () => {
  const html = await readFile(new URL('./panel.html', import.meta.url), 'utf8')
  const script = html.split('<script>')[1].split('</script>')[0]
  const nodes: Record<string, any> = {}
  for (const id of ['status','diagnostic','cell','check','comparison','image','no-image','refresh','run-check','compare']) {
    nodes[id] = { hidden: false, disabled: false, textContent: '', src: '', removeAttribute() { this.src = '' }, addEventListener(_event: string, callback: () => void) { this.click = callback } }
  }
  let finish!: (value: unknown) => void
  const pending = new Promise(resolve => { finish = resolve })
  let event!: (state: unknown) => void
  const context = { document: { getElementById: (id: string) => nodes[id] }, orca: { plugin: { request: () => pending, on: (_name: string, cb: typeof event) => { event = cb } } } }
  runInNewContext(script, context)
  assert.equal(nodes.refresh.disabled, true)
  const base = { status: 'Online', endpoint: 'local', cell: 'new', diagnostic: '', check: 'Not run', comparison: 'new', screenshot: '' }
  event({ ...base, revision: 5 }); finish({ ...base, revision: 4, cell: 'old', comparison: 'old' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(nodes.cell.textContent, 'Lib / Cell / View: new'); assert.equal(nodes.comparison.textContent, 'new'); assert.equal(nodes.refresh.disabled, false)
  nodes.image.src = 'old image'; nodes.image.hidden = false
  event({ ...base, revision: 6, screenshot: '1:100' })
  assert.equal(nodes.image.src, 'old image'); assert.equal(nodes.image.hidden, false)
})

import { createMockDaemon, generateSamplePng } from '../scripts/mock-daemon.mjs'
import { MAX_RESPONSE_BYTES, MAX_SCREENSHOT_BYTES, IMAGE_CHUNK_CHARS } from './worker'

test('times out a hung daemon cleanly and recovers on the next queued request', async () => {
  let attempt = 0
  const peers: import('node:net').Socket[] = []
  const server = createServer({ allowHalfOpen: true }, socket => {
    peers.push(socket)
    attempt++
    socket.resume()
    if (attempt === 1) {
      // Simulate a hung Virtuoso daemon that accepts TCP but never responds
      return
    }
    socket.on('end', () => socket.end('\x02"recovered/cell/schematic"'))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    const timedOut = sendSkill('127.0.0.1', port, 'hang()', { timeoutMs: 80, daemonTimeoutSec: 1 })
    const recovered = sendSkill('127.0.0.1', port, 'ok()', { timeoutMs: 1000, daemonTimeoutSec: 1 })
    await assert.rejects(timedOut, /Daemon timed out/)
    assert.equal(await recovered, '"recovered/cell/schematic"')
    assert.equal(attempt, 2)
  } finally {
    for (const peer of peers) peer.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('recovers cleanly when daemon abruptly drops connection mid-response', async () => {
  let attempt = 0
  const server = createServer({ allowHalfOpen: true }, socket => {
    attempt++
    socket.on('error', () => {})
    socket.resume()
    socket.on('end', () => {
      if (attempt === 1) {
        socket.write('\x02partial')
        setTimeout(() => socket.resetAndDestroy(), 15)
      } else {
        socket.end('\x02"after/reset/schematic"')
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    const first = sendSkill('127.0.0.1', port, '1', { timeoutMs: 1000 })
    const second = sendSkill('127.0.0.1', port, '2', { timeoutMs: 1000 })
    await assert.rejects(first)
    assert.equal(await second, '"after/reset/schematic"')
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('rejects oversize daemon responses (> 1 MiB) and keeps queue usable', async () => {
  let attempt = 0
  const server = createServer({ allowHalfOpen: true }, socket => {
    attempt++
    socket.on('error', () => {})
    socket.resume()
    socket.on('end', () => {
      if (attempt === 1) {
        socket.end(Buffer.concat([Buffer.from([2]), Buffer.alloc(MAX_RESPONSE_BYTES + 64, 65)]))
      } else {
        socket.end('\x02"small/ok/schematic"')
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    await assert.rejects(sendSkill('127.0.0.1', port, 'big()', { timeoutMs: 2000 }), /Response too large/)
    assert.equal(await sendSkill('127.0.0.1', port, 'small()', { timeoutMs: 2000 }), '"small/ok/schematic"')
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('transitions offline -> online -> restart -> online using standalone mock daemon and sample PNG', async () => {
  // Reserve an ephemeral port, then close it so the worker starts offline
  const probe = await createMockDaemon({ port: 0, quiet: true })
  const port = probe.port
  await probe.close()

  const dir = await mkdtemp(join(tmpdir(), 'orca-bridge-reconnect-'))
  const pngPath = join(dir, 'sample.png')
  const samplePng = generateSamplePng({ width: 96, height: 64 })
  await writeFile(pngPath, samplePng)

  const host = mockHost({
    capabilities: ['settings:own'],
    settings: { host: '127.0.0.1', port, screenshot: pngPath }
  })
  const worker = await mountWorker(workerModule, { host })
  let daemon: Awaited<ReturnType<typeof createMockDaemon>> | undefined
  try {
    // 1. Offline initially, yet local PNG screenshot still loads
    const offline1 = await worker.request('bridge.refresh')
    assert.equal(offline1.status, 'Offline')
    assert.equal(offline1.cell, 'Unavailable')
    assert.ok(offline1.diagnostic.length > 0)
    assert.ok(offline1.screenshot.startsWith('1:'))
    const img = await worker.request('bridge.image', { offset: 0 })
    assert.equal(img.data, samplePng.toString('base64'))

    // 2. Start mock daemon on the same port -> transitions to Online
    daemon = await createMockDaemon({ port, cell: 'pdk/opamp/schematic', checkResult: 't', quiet: true })
    const online1 = await worker.request('bridge.refresh')
    assert.equal(online1.status, 'Online')
    assert.equal(online1.cell, 'pdk/opamp/schematic')
    assert.equal(online1.diagnostic, '')
    const check1 = await worker.request('bridge.check')
    assert.ok(check1.check.includes('Passed'))

    // 3. Stop mock daemon (Virtuoso restart/crash) -> transitions back to Offline and resets check
    await daemon.close()
    daemon = undefined
    const offline2 = await worker.request('bridge.refresh')
    assert.equal(offline2.status, 'Offline')
    assert.equal(offline2.cell, 'Unavailable')
    assert.equal(offline2.check, 'Not run (cellview changed)')
    assert.ok(offline2.diagnostic.length > 0)

    // 4. Restart mock daemon with a different cellview and failing schCheck -> recovers Online
    daemon = await createMockDaemon({ port, cell: 'pdk/lna/layout', checkResult: 'nil', quiet: true })
    const online2 = await worker.request('bridge.refresh')
    assert.equal(online2.status, 'Online')
    assert.equal(online2.cell, 'pdk/lna/layout')
    assert.equal(online2.diagnostic, '')
    const check2 = await worker.request('bridge.check')
    assert.ok(check2.check.includes('Failed'))
  } finally {
    await worker.deactivate()
    if (daemon) await daemon.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('enforces exact 8 MiB PNG boundary, path checks, and bounded chunk transfer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-bridge-png-bound-'))
  try {
    const exactPath = join(dir, 'exact-8mib.png')
    const overPath = join(dir, 'over-8mib.png')
    const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

    // Exact 8 MiB boundary with valid PNG header must succeed
    const exactBytes = Buffer.alloc(MAX_SCREENSHOT_BYTES, 0x2a)
    pngSig.copy(exactBytes)
    await writeFile(exactPath, exactBytes)

    // 8 MiB + 1 byte with valid PNG header must fail
    const overBytes = Buffer.alloc(MAX_SCREENSHOT_BYTES + 1, 0x2a)
    pngSig.copy(overBytes)
    await writeFile(overPath, overBytes)
    await assert.rejects(screenshot(overPath), /no larger than/)

    // Relative paths and directories must fail
    await assert.rejects(screenshot('relative/shot.png'), /absolute/)
    await assert.rejects(screenshot(dir), /regular file/)

    // Stream exact 8 MiB PNG through worker bridge.image in bounded chunks
    const host = mockHost({
      capabilities: ['settings:own'],
      settings: { host: '127.0.0.1', port: 1, screenshot: exactPath }
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      const refreshed = await worker.request('bridge.refresh')
      assert.ok(refreshed.screenshot.startsWith('1:'))
      const expectedB64 = exactBytes.toString('base64')
      let assembled = ''
      let chunks = 0
      while (assembled.length < expectedB64.length) {
        const part = await worker.request('bridge.image', { offset: assembled.length })
        assert.equal(part.version, refreshed.screenshot)
        assert.equal(part.total, expectedB64.length)
        assert.ok(part.data.length > 0 && part.data.length <= IMAGE_CHUNK_CHARS)
        assembled += part.data
        chunks++
      }
      assert.ok(chunks > 1)
      assert.equal(assembled, expectedB64)

      // Out-of-range and non-integer offsets must be rejected
      await assert.rejects(worker.request('bridge.image', { offset: -1 }), /Invalid screenshot offset/)
      await assert.rejects(worker.request('bridge.image', { offset: 1.5 }), /Invalid screenshot offset/)
      await assert.rejects(worker.request('bridge.image', { offset: Number.NaN }), /Invalid screenshot offset/)
      await assert.rejects(worker.request('bridge.image', { offset: expectedB64.length + 1 }), /Invalid screenshot offset/)
    } finally {
      await worker.deactivate()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('serializes concurrent SKILL calls in FIFO order and isolates NAK errors', async () => {
  const order: string[] = []
  const daemon = await createMockDaemon({
    port: 0,
    delayMs: 25,
    quiet: true,
    onRequest(payload) {
      order.push(payload.skill)
      if (payload.skill === 'fail()') return '\x15SKILL syntax error'
      return `\x02"${payload.skill}"`
    }
  })
  try {
    const calls = [
      sendSkill(daemon.host, daemon.port, 'cmd1()', { timeoutMs: 2000 }),
      sendSkill(daemon.host, daemon.port, 'fail()', { timeoutMs: 2000 }),
      sendSkill(daemon.host, daemon.port, 'cmd3()', { timeoutMs: 2000 }),
      sendSkill(daemon.host, daemon.port, 'cmd4()', { timeoutMs: 2000 })
    ]
    const results = await Promise.allSettled(calls)
    assert.equal(results[0].status, 'fulfilled')
    assert.equal(results[0].value, '"cmd1()"')
    assert.equal(results[1].status, 'rejected')
    assert.match(String(results[1].reason), /SKILL syntax error/)
    assert.equal(results[2].status, 'fulfilled')
    assert.equal(results[2].value, '"cmd3()"')
    assert.equal(results[3].status, 'fulfilled')
    assert.equal(results[3].value, '"cmd4()"')
    assert.deepEqual(order, ['cmd1()', 'fail()', 'cmd3()', 'cmd4()'])
    assert.equal(daemon.getState().maxConcurrent, 1)
  } finally {
    await daemon.close()
  }
})

test('refresh scheduler backs off, resets on recovery and manual refresh, and stops', async () => {
  let callback: (() => void) | undefined
  let scheduled = 0
  let clears = 0
  let status: 'Online' | 'Offline' = 'Offline'
  const timers = {
    set: ((fn: () => void, ms: number) => { callback = fn; scheduled = ms; return 1 }) as unknown as typeof setTimeout,
    clear: (() => { clears++; callback = undefined }) as typeof clearTimeout,
  }
  const scheduler = workerModule.createRefreshScheduler(async () => ({ status } as import('./protocol').State), timers)
  await scheduler.run(); assert.equal(scheduled, 30000)
  for (const expected of [60000, 120000, 240000, 300000, 300000]) {
    callback?.(); await new Promise(resolve => setTimeout(resolve, 0)); assert.equal(scheduled, expected)
  }
  status = 'Online'; callback?.(); await new Promise(resolve => setTimeout(resolve, 0)); assert.equal(scheduled, 30000)
  status = 'Offline'; await scheduler.run(); await scheduler.run(); assert.equal(scheduled, 60000)
  await scheduler.run(true); assert.equal(scheduled, 30000)
  scheduler.stop(); assert.equal(callback, undefined); assert.ok(clears > 0)
})

test('queued requests time out while waiting and never reach the daemon', async () => {
  let calls = 0
  const server = createServer({ allowHalfOpen: true }, socket => {
    calls++; socket.resume(); socket.on('end', () => setTimeout(() => socket.end('\x02done'), 120))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as { port: number }).port
    const first = sendSkill('127.0.0.1', port, 'first', { timeoutMs: 500 })
    const second = sendSkill('127.0.0.1', port, 'second', { timeoutMs: 30 })
    await assert.rejects(second)
    assert.equal(await first, 'done')
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(calls, 1)
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})
