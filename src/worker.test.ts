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
    socket.on('end', () => setTimeout(() => { concurrent--; socket.end(JSON.parse(raw).skill.includes('schCheck') ? `\x02${cell}|t` : `\x02${cell}`) }, slow ? 6000 : 1))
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
