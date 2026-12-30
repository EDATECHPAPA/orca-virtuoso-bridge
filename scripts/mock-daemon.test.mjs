import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnection } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMockDaemon, generateSamplePng, parseCliArgs } from './mock-daemon.mjs'

function rawQuery(host, port, payload) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port, allowHalfOpen: true })
    const chunks = []
    socket.on('connect', () => socket.end(typeof payload === 'string' ? payload : JSON.stringify(payload)))
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('error', reject)
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

test('parseCliArgs parses defaults, custom options, and rejects invalid arguments', () => {
  const defaults = parseCliArgs([])
  assert.equal(defaults.host, '127.0.0.1')
  assert.equal(defaults.port, 65432)
  assert.equal(defaults.cell, 'analogLib/inv_x1/schematic')
  assert.equal(defaults.checkResult, 't')
  assert.equal(defaults.delayMs, 0)

  const custom = parseCliArgs([
    '--host', '127.0.0.1',
    '--port', '65500',
    '--cell', 'mylib/opamp/schematic',
    '--check', 'nil',
    '--delay-ms', '250',
    '--screenshot', '/tmp/mock.png',
    '--quiet'
  ])
  assert.equal(custom.port, 65500)
  assert.equal(custom.cell, 'mylib/opamp/schematic')
  assert.equal(custom.checkResult, 'nil')
  assert.equal(custom.delayMs, 250)
  assert.equal(custom.screenshot, '/tmp/mock.png')
  assert.equal(custom.quiet, true)

  assert.throws(() => parseCliArgs(['--port', '70000']), /port/)
  assert.throws(() => parseCliArgs(['--delay-ms', '-10']), /delay-ms/)
  assert.throws(() => parseCliArgs(['--unknown']), /Unknown option/)
})

test('generateSamplePng creates a valid PNG with IHDR, IDAT, and IEND chunks', () => {
  const png = generateSamplePng({ width: 32, height: 24 })
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR')
  assert.equal(png.readUInt32BE(16), 32)
  assert.equal(png.readUInt32BE(20), 24)
  assert.ok(png.includes(Buffer.from('IDAT', 'ascii')))
  assert.equal(png.subarray(png.length - 8, png.length - 4).toString('ascii'), 'IEND')
})

test('createMockDaemon speaks \\x02/\\x15 protocol, mutates state, and writes sample PNG', async () => {
  const daemon = await createMockDaemon({
    port: 0,
    cell: 'mylib/inv/schematic',
    checkResult: 't',
    quiet: true
  })
  const dir = await mkdtemp(join(tmpdir(), 'mock-daemon-test-'))
  try {
    const cellRes = await rawQuery(daemon.host, daemon.port, { skill: 'geGetEditCellView()', timeout: 10 })
    assert.equal(cellRes, '\x02"mylib/inv/schematic"')

    const checkRes = await rawQuery(daemon.host, daemon.port, { skill: 'schCheck(c)', timeout: 10 })
    assert.equal(checkRes, '\x02"mylib/inv/schematic|t"')

    daemon.setCheckResult('error:floating net')
    const checkErr = await rawQuery(daemon.host, daemon.port, { skill: 'schCheck(c)', timeout: 10 })
    assert.equal(checkErr, '\x15floating net')

    daemon.setCell('NO_CELLVIEW')
    const noCell = await rawQuery(daemon.host, daemon.port, { skill: 'geGetEditCellView()', timeout: 10 })
    assert.equal(noCell, '\x02"NO_CELLVIEW"')
    const noCellCheck = await rawQuery(daemon.host, daemon.port, { skill: 'schCheck(c)', timeout: 10 })
    assert.equal(noCellCheck, '\x15No active cellview')

    const badJson = await rawQuery(daemon.host, daemon.port, '{not-json')
    assert.equal(badJson, '\x15Invalid request JSON')

    const shot = await daemon.writeScreenshot(join(dir, 'sample.png'), { width: 64, height: 48 })
    const fileBytes = await readFile(shot.path)
    assert.equal(fileBytes.length, shot.bytes)
    assert.deepEqual(fileBytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  } finally {
    await daemon.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('createMockDaemon supports offline-to-online restart on the same TCP port', async () => {
  const first = await createMockDaemon({ port: 0, cell: 'libA/cellA/schematic', quiet: true })
  const port = first.port
  try {
    assert.equal(await rawQuery('127.0.0.1', port, { skill: 'geGetEditCellView()', timeout: 10 }), '\x02"libA/cellA/schematic"')
  } finally {
    await first.close()
  }

  // While stopped, connections must fail (offline)
  await assert.rejects(rawQuery('127.0.0.1', port, { skill: 'geGetEditCellView()', timeout: 10 }))

  // Restart on the same port (online again)
  const second = await createMockDaemon({ port, cell: 'libB/cellB/layout', quiet: true })
  try {
    assert.equal(await rawQuery('127.0.0.1', port, { skill: 'geGetEditCellView()', timeout: 10 }), '\x02"libB/cellB/layout"')
  } finally {
    await second.close()
  }
})
