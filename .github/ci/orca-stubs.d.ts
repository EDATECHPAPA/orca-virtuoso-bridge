declare module 'orca' {
  export interface PluginRequests {}
  export interface PluginPanelEvents {}
  export type PluginRequestInput<K extends keyof PluginRequests> =
    PluginRequests[K] extends { input: infer I } ? I : undefined
  export type PluginRequestOutput<K extends keyof PluginRequests> =
    PluginRequests[K] extends { output: infer O } ? O : unknown
}

declare module 'orca/worker' {
  import type { PluginPanelEvents, PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'

  export type Disposable = { dispose(): void }
  export type PanelCaller = { id: string; surface: 'panel' | 'editor'; contributionId: string }
  export type PanelRequestContext = { panel: PanelCaller; signal: AbortSignal }

  export type OrcaWorkerApi = {
    readonly host: {
      call(method: string, params?: unknown): Promise<unknown>
    }
    readonly settings: {
      get(): Promise<Record<string, unknown>>
    }
    readonly panels: {
      handle<K extends keyof PluginRequests>(
        name: K,
        handler: (
          input: PluginRequestInput<K>,
          context: PanelRequestContext
        ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>
      ): Disposable
      post<K extends keyof PluginPanelEvents>(
        event: K,
        payload: PluginPanelEvents[K],
        options?: { panel?: string }
      ): void
    }
    log(message: string): void
  }
}

declare module 'orca/testing' {
  import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
  import type { OrcaWorkerApi } from 'orca/worker'

  export type MockHostOptions = {
    capabilities?: readonly string[]
    results?: Record<string, unknown>
    settings?: Record<string, unknown>
  }

  export type MockHost = {
    readonly calls: readonly { method: string; params: unknown }[]
    callsOf(method: string): unknown[]
    data(): {
      storage: Record<string, unknown>
      settings: Record<string, unknown>
      secrets: Record<string, unknown>
    }
  }

  export type WorkerModule = {
    default?: (orca: OrcaWorkerApi) => unknown
    deactivate?: () => unknown
    [name: string]: unknown
  }

  export type TestWorker = {
    readonly host: MockHost
    readonly logs: readonly string[]
    readonly posts: readonly { event: string; payload?: unknown; panel?: string }[]
    request<K extends keyof PluginRequests>(
      name: K,
      input?: PluginRequestInput<K>,
      caller?: { panel?: string }
    ): Promise<PluginRequestOutput<K>>
    deactivate(): Promise<void>
  }

  export function mockHost(options?: MockHostOptions): MockHost
  export function mountWorker(module: WorkerModule, options?: { host?: MockHost }): Promise<TestWorker>
  export function test(name: string, fn: () => unknown): Promise<void>
  export const assert: {
    (value: unknown, message?: string): asserts value
    ok(value: unknown, message?: string): asserts value
    equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    notEqual(actual: unknown, expected: unknown, message?: string): void
    deepEqual<T>(actual: unknown, expected: T, message?: string): asserts actual is T
    match(value: string, pattern: RegExp, message?: string): void
    throws(fn: () => unknown, expected?: RegExp | Error | ((error: unknown) => boolean)): void
    rejects(
      promise: Promise<unknown> | (() => Promise<unknown>),
      expected?: RegExp | Error | ((error: unknown) => boolean)
    ): Promise<void>
    fail(message?: string): never
  }
}
