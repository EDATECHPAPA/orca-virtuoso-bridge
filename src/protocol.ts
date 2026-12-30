export type State = { revision?: number; status: string; endpoint: string; cell: string; diagnostic: string; check: string; comparison: string; screenshot: string }
export {}
declare module 'orca' {
  interface PluginRequests {
    'bridge.refresh': { output: State }
    'bridge.image': { input: { offset: number }; output: { data: string; total: number; version: string } }
    'bridge.check': { output: State }
    'bridge.compare': { output: State }
  }
  interface PluginPanelEvents { 'bridge.changed': State }
}
