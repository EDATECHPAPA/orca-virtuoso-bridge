import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import * as moduleApi from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SHIM_URL = new URL('./orca-testing-shim.mjs', import.meta.url).href

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'orca/testing') {
    return { url: SHIM_URL, shortCircuit: true }
  }

  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
    const candidate = new URL(specifier, context.parentURL)
    if (!/\.[a-z0-9]+$/i.test(candidate.pathname)) {
      const tsPath = `${fileURLToPath(candidate)}.ts`
      if (existsSync(tsPath)) {
        return { url: pathToFileURL(tsPath).href, shortCircuit: true }
      }
    }
  }

  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  if (url.endsWith('.ts')) {
    if (typeof moduleApi.stripTypeScriptTypes !== 'function') {
      throw new Error('Node.js 22.13+ is required for standalone TypeScript test loading (or run `orca plugin test .`).')
    }
    const source = await readFile(fileURLToPath(url), 'utf8')
    return {
      format: 'module',
      shortCircuit: true,
      source: moduleApi.stripTypeScriptTypes(source)
    }
  }

  return nextLoad(url, context)
}
