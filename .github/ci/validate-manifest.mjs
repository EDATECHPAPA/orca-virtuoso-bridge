import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = process.cwd()
const manifestPath = resolve(root, 'orca-plugin.json')
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))

assert.equal(manifest.manifestVersion, 2, 'manifestVersion must be 2')
assert.equal(typeof manifest.id, 'string', 'id must be a string')
assert.ok(manifest.id.length > 0, 'id must not be empty')
assert.ok(!manifest.id.startsWith('orca-'), 'manifest id must NOT start with "orca-"')
assert.match(manifest.version, /^\d+\.\d+\.\d+(?:[-+].+)?$/, 'version must be valid semver')
assert.equal(manifest.execution, 'trusted-worker', 'execution profile must be trusted-worker')
assert.equal(typeof manifest.main, 'string', 'main entry must be defined')

await access(resolve(root, manifest.main))

for (const panel of manifest.contributes?.panels ?? []) {
  assert.equal(typeof panel.id, 'string', 'panel id must be a string')
  assert.equal(typeof panel.entry, 'string', 'panel entry must be a string')
  await access(resolve(root, panel.entry))
}

const settingsKeys = new Set()
for (const setting of manifest.contributes?.settings ?? []) {
  assert.equal(typeof setting.key, 'string', 'setting key must be a string')
  assert.ok(!settingsKeys.has(setting.key), `duplicate setting key: ${setting.key}`)
  settingsKeys.add(setting.key)
}

console.log(`Manifest validation passed: ${manifest.id}@${manifest.version} (${manifest.execution})`)
