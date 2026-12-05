import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import ipaddr from 'ipaddr.js'
import { isObject, sinkPlugins, type JsonObject } from '@hrmc/shared'
import { signWebhook } from '../../core/crypto'
import { z } from 'zod'
import { fail } from '../../core/errors'
import type { DeliveryPayload, DeliveryResult, EventSinkPlugin } from '../registry'

// Pin the checked address to the connection when public-only delivery is configured.
async function publicRequest(url: URL, method: string, headers: Headers, body: string, signal: AbortSignal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const { address } = await lookup(hostname)
  if (ipaddr.process(address).range() !== 'unicast') throw new Error('目标地址不允许投递')
  const request = url.protocol === 'https:' ? https.request : http.request
  return new Promise<Response>((resolve, reject) => {
    const req = request(url, {
      hostname: address, servername: hostname, method, signal,
      headers: { ...Object.fromEntries(headers), host: url.host },
    }, res => {
      const status = res.statusCode!
      if ([204, 205, 304].includes(status)) res.resume()
      resolve(new Response([204, 205, 304].includes(status) ? null : Readable.toWeb(res) as ReadableStream, { status }))
    })
    req.on('error', reject)
    req.end(body)
  })
}
async function responsePrefix(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < 4096) {
      const { done, value } = await reader.read()
      if (done) { text += decoder.decode(); break }
      text += decoder.decode(value, { stream: true })
    }
  } finally { await reader.cancel() }
  return text.slice(0, 4096).replaceAll('\u0000', '')
}

export async function deliverWebhook(job: DeliveryPayload, config: JsonObject): Promise<DeliveryResult> {
  const body = JSON.stringify(job.snapshot)
  const timestamp = String(Math.floor(Date.now() / 1000))
  try {
    const headers = new Headers()
    if (isObject(config.headers)) {
      for (const [k, v] of Object.entries(config.headers)) headers.set(k, String(v))
    }
    if (typeof config.authHeader === 'string') headers.set('authorization', config.authHeader)
    for (const [key, value] of Object.entries({
      'Content-Type': 'application/cloudevents+json',
      'X-HRMC-Delivery-Id': job.id, 'X-HRMC-Event-Id': job.snapshot.id,
      'X-HRMC-Event-Type': job.snapshot.type, 'X-HRMC-Timestamp': timestamp,
      'X-HRMC-Signature': signWebhook(job.signingSecret, timestamp, body), 'X-HRMC-Attempt': job.attempt,
    })) headers.set(key, String(value))
    const url = new URL(String(config.url))
    const method = String(config.method ?? 'POST')
    const signal = AbortSignal.timeout(Number(config.timeout ?? job.timeoutMs))
    const response = job.allowPrivate
      ? await fetch(url, { method, headers, body, signal, redirect: 'manual' })
      : await publicRequest(url, method, headers, body, signal)
    const status = response.status
    const success = [200, 201, 202, 204].includes(status)
    return { status, responseBody: await responsePrefix(response), error: success ? null : 'HTTP ' + status,
      retryable: status === 408 || status === 429 || status >= 500 }
  } catch (error) {
    return { status: null, responseBody: '', error: error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) ? 'Webhook 请求超时' : 'Webhook 请求失败', retryable: true }
  }
}

const webhookConfig = z.object({
  url: z.string().url().refine(value => ['http:', 'https:'].includes(new URL(value).protocol) && !new URL(value).username && !new URL(value).password),
  method: z.enum(['POST', 'PUT']).default('POST'), timeout: z.number().int().min(100).max(2147483647).optional(),
  headers: z.record(z.string()).optional(), authHeader: z.string().optional(),
}).passthrough()

export const webhook: EventSinkPlugin = {
  type: 'webhook',
  displayName: sinkPlugins.webhook.name,
  getConfigSchema: () => ({
    ...sinkPlugins.webhook.configSchema,
    properties: {
      ...sinkPlugins.webhook.configSchema.properties,
      headers: { type: 'object', additionalProperties: { type: 'string' }, writeOnly: true },
      authHeader: { type: 'string', title: 'Authorization', format: 'password' },
    },
  }),
  validateConfig(config) {
    const result = webhookConfig.safeParse(config)
    if (!result.success) fail('INVALID_CONFIG', 'Webhook 配置无效', result.error.issues)
  },
  deliver: deliverWebhook,
}
