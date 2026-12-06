import { afterEach, expect, it, vi } from 'vitest'
import { deliverWebhook } from '../plugins/sinks/webhook'
import { mask, readConfig, updateConfig } from '../core/secretConfig'

const job = { id: 'dlv_1', snapshot: { id: 'evt_1', type: 'hr.webhook.delivery.tested' }, attempt: 1, signingSecret: 'fixture', timeoutMs: 100, allowPrivate: true }
const config = { url: 'http://receiver.example/events' }
afterEach(() => vi.unstubAllGlobals())

it.each([200, 201, 202, 204, 400, 401, 403, 404, 408, 429, 500, 503])('classifies HTTP %i and captures the response prefix', async status => {
  vi.stubGlobal('fetch', async () => new Response(status === 204 ? null : '好'.repeat(5000), { status }))
  const result = await deliverWebhook(job, config)
  expect(result.status).toBe(status)
  expect(result.error).toBe(status < 300 ? null : 'HTTP ' + status)
  expect(result.retryable).toBe([408, 429, 500, 503].includes(status))
  expect(result.responseBody).toBe(status === 204 ? '' : '好'.repeat(4096))
})
it.each(['TimeoutError', 'TypeError'])('retries %s without recording credentials from the exception', async name => {
  vi.stubGlobal('fetch', async () => { throw new DOMException('sensitive header value', name) })
  const result = await deliverWebhook(job, config)
  expect(result).toMatchObject({ status: null, retryable: true })
  expect(result.error).not.toContain('sensitive')
})
it('keeps ciphertext stable when clients omit or mask credentials, including nested headers', () => {
  const key = '12'.repeat(32)
  const input = { ...config, authHeader: 'Bearer private', headers: { Authorization: 'private' }, items: [{ password: 'private' }] }
  const first = updateConfig({}, null, input, key)
  expect(first.publicFields).toMatchObject({ authHeader: mask, headers: { Authorization: mask }, items: mask })
  const updated = updateConfig(first.publicFields, first.encrypted, { headers: { Authorization: mask }, timeout: 123 }, key)
  expect(updated.encrypted).toBe(first.encrypted)
  expect(readConfig(updated.publicFields, updated.encrypted, key)).toEqual({ ...input, timeout: 123 })
})
