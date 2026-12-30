import type { Server } from 'node:net'

export interface SamplePngOptions {
  width?: number
  height?: number
}

export interface MockDaemonState {
  cell: string
  checkResult: string
  delayMs: number
  error: string
  defaultResponse: string
  requests: number
  activeConnections: number
  maxConcurrent: number
}

export interface MockDaemonOptions {
  host?: string
  port?: number
  cell?: string
  checkResult?: string
  delayMs?: number
  error?: string
  defaultResponse?: string
  maxRequestBytes?: number
  quiet?: boolean
  logger?: (message: string) => void
  onRequest?: (
    payload: { skill: string; timeout?: number },
    state: MockDaemonState
  ) => string | null | undefined
}

export interface MockDaemonController {
  server: Server
  host: string
  port: number
  endpoint: string
  getState(): MockDaemonState
  setCell(nextCell: string): void
  setCheckResult(nextResult: string): void
  setDelayMs(ms: number): void
  setError(message: string): void
  writeScreenshot(filePath: string, dims?: SamplePngOptions): Promise<{ path: string; bytes: number }>
  close(): Promise<void>
}

export function generateSamplePng(options?: SamplePngOptions): Buffer
export function evaluateMockSkill(skill: string, state: Pick<MockDaemonState, 'cell' | 'checkResult' | 'error' | 'defaultResponse'>): string
export function createMockDaemon(options?: MockDaemonOptions): Promise<MockDaemonController>
export function parseCliArgs(argv: string[]): {
  host: string
  port: number
  cell: string
  checkResult: string
  delayMs: number
  error: string
  screenshot: string
  quiet: boolean
  help: boolean
}
