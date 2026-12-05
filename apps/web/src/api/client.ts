import { useSyncExternalStore } from 'react'
import type { ApiClient } from '@hrmc/shared'
import { MockEngine, STORAGE_KEY } from './mockEngine'
export type { ApiClient } from '@hrmc/shared'

const engine = new MockEngine(window.localStorage)
async function run<T>(action: () => T | Promise<T>): Promise<T> {
  const execute = async () => {
    engine.refresh()
    return await action()
  }
  if (navigator.locks) return navigator.locks.request(STORAGE_KEY, execute)
  return execute()
}
export const apiClient: ApiClient = {
  getSnapshot: engine.getSnapshot,
  subscribe: engine.subscribe,
  reset: () => run(() => engine.reset()),
  saveSource: (input) => run(() => engine.saveSource(input)),
  deleteSource: (code) => run(() => engine.deleteSource(code)),
  toggleSource: (code) => run(() => engine.toggleSource(code)),
  testSource: (code) => run(() => engine.testSource(code)),
  rotateKey: (code, kind) => run(() => engine.rotateKey(code, kind)),
  saveDefinition: (input) => run(() => engine.saveDefinition(input)),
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
export function useRuntime() {
  return useSyncExternalStore(apiClient.subscribe, apiClient.getSnapshot)
}
window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY) engine.refresh()
})
window.setInterval(() => {
  void run(() => engine.tick())
}, 1000)
