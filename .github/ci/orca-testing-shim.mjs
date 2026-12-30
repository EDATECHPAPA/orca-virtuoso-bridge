import test from 'node:test'
import assert from 'node:assert/strict'

export { test, assert }

export function mockHost(options = {}) {
  const calls = []
  const settings = { ...(options.settings ?? {}) }
  const storage = {}
  const secrets = {}

  return {
    calls,
    callsOf(method) {
      return calls.filter((c) => c.method === method).map((c) => c.params)
    },
    data() {
      return { storage, settings, secrets }
    },
    async _call(method, params) {
      calls.push({ method, params })
      const override = options.results?.[method]
      if (typeof override === 'function') return override(params)
      if (override !== undefined) return override
      return undefined
    }
  }
}

export async function mountWorker(workerModule, options = {}) {
  const host = options.host ?? mockHost()
  const handlers = new Map()
  const posts = []
  const logs = []

  const orca = {
    host: {
      call(method, params) {
        return host._call(method, params)
      }
    },
    settings: {
      async get() {
        return { ...host.data().settings }
      }
    },
    panels: {
      handle(name, handler) {
        handlers.set(name, handler)
        return {
          dispose() {
            if (handlers.get(name) === handler) handlers.delete(name)
          }
        }
      },
      post(event, payload, opts) {
        posts.push({ event, payload, panel: opts?.panel })
      }
    },
    log(message) {
      logs.push(String(message))
    }
  }

  await workerModule.default?.(orca)

  return {
    host,
    logs,
    posts,
    async request(name, input, caller) {
      const handler = handlers.get(name)
      if (!handler) {
        const err = new Error(`Unhandled request: ${name}`)
        err.code = 'unknown_method'
        throw err
      }
      const controller = new AbortController()
      return await handler(input, {
        panel: { id: caller?.panel ?? 'panel-1', surface: 'panel', contributionId: caller?.panel ?? 'bridge' },
        signal: controller.signal
      })
    },
    async deactivate() {
      handlers.clear()
      await workerModule.deactivate?.()
    }
  }
}
