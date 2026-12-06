import { useSyncExternalStore } from 'react'
import { sourcePlugins, type ApiClient, type SourcePlugin } from '@hrmc/shared'
import { MockEngine, STORAGE_KEY } from './mockEngine'
import { HttpApiClient } from './httpClient'
export type { ApiClient } from '@hrmc/shared'

function mockClient(): ApiClient {
  const engine = new MockEngine(window.localStorage)
  window.addEventListener('storage', event => {
    if (event.key === STORAGE_KEY) engine.refresh()
  })
  async function run<T>(action: () => T | Promise<T>, refreshBefore = true): Promise<T> {
    const execute = async () => {
      if (refreshBefore) engine.refresh()
      return await action()
    }
    if (navigator.locks) return navigator.locks.request(STORAGE_KEY, execute)
    return execute()
  }
  return {
    getSnapshot: engine.getSnapshot,
    subscribe: engine.subscribe,
    reset: () => run(() => engine.reset()),
    saveSource: (input) => run(() => engine.saveSource(input)),
    deleteSource: (code) => run(() => engine.deleteSource(code)),
    toggleSource: (code) => run(() => engine.toggleSource(code)),
    rotateKey: (code, kind) => run(() => engine.rotateKey(code, kind)),
    // Apply the new retention period before pruning historical instances.
    saveDefinition: (input) => run(() => engine.saveDefinition(input), false),
    publishVersion: (...args) => run(() => engine.publishVersion(...args)),
    dryRun: (input) => run(() => engine.dryRun(input)),
    publishEvent: (input) => run(() => engine.publishEvent(input)),
    publishBatch: (inputs) => run(() => engine.publishBatch(inputs)),
    getTrace: (id) => run(() => engine.getTrace(id)),
    readResource: (actor, uri) => run(() => engine.readResource(actor, uri)),
    saveConsumer: (input) => run(() => engine.saveConsumer(input)),
    saveSubscription: (input) => run(() => engine.saveSubscription(input)),
    transitionSubscription: (...args) => run(() => engine.transitionSubscription(...args)),
    previewFilter: (expr, data) => run(() => engine.previewFilter(expr, data)),
    retry: (ids) => run(() => engine.retry(ids)),
    replay: (ids, target) => run(() => engine.replay(ids, target)),
    callTool: (...args) => run(() => engine.callTool(...args)),
  }
}
export const apiMode = import.meta.env.VITE_API_MODE === 'mock' ? 'mock' : 'http'
const http = apiMode === 'http' ? new HttpApiClient() : undefined
export const apiClient: ApiClient = http ?? mockClient()
export const supportedSourcePlugins = (): SourcePlugin[] => http?.meta.supportedSourcePlugins ?? Object.keys(sourcePlugins) as SourcePlugin[]
export const refreshData = () => http?.refresh() ?? Promise.resolve()
export const onAuthRequired = (callback: () => void) => http?.onAuthRequired(callback)
export const setAdminToken = (token: string | null) => http?.setToken(token)
export function useAdminAuthRequired() {
  return useSyncExternalStore(apiClient.subscribe, () => http?.meta.adminAuthRequired ?? false)
}
export function useConnectionError() {
  return useSyncExternalStore(apiClient.subscribe, () => http?.error ?? '')
}
export function useRuntime() {
  return useSyncExternalStore(apiClient.subscribe, apiClient.getSnapshot)
}
if (http) void http.refresh().catch(() => {})
