import { isUtf8 } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { isObject, validatePayload } from '@hrmc/shared'
import type { JsonObject, Schema } from '@hrmc/shared'
import { signWebhook } from '../../../apps/server/src/core/crypto'
import type { CloudEvent, Receipt } from './types'

export function verifySignature(secret: string, timestamp: string | undefined, signature: string | undefined,
  rawBody: string, maxSkewSec = 300, nowSec = Math.floor(Date.now() / 1000)) {
  if (!timestamp || !/^\d+$/.test(timestamp) || !signature) return false
  const seconds = Number(timestamp)
  if (!Number.isSafeInteger(seconds) || Math.abs(nowSec - seconds) > maxSkewSec) return false
  const expected = Buffer.from(signWebhook(secret, timestamp, rawBody))
  const actual = Buffer.from(signature)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function isCloudEvent(value: unknown): value is CloudEvent {
  return isObject(value) && value.specversion === '1.0' && isObject(value.data) &&
    [value.id, value.type, value.source, value.traceid].every(s => typeof s === 'string' && s.length > 0) &&
    typeof value.hopcount === 'number' && Number.isSafeInteger(value.hopcount) && value.hopcount >= 0 &&
    (value.parentid === undefined || typeof value.parentid === 'string')
}

export function parseCloudEvent(rawBody: string): CloudEvent {
  const value: unknown = JSON.parse(rawBody)
  if (!isCloudEvent(value)) throw new Error('CloudEvents 1.0 信封无效')
  return value
}

export interface WebhookOptions<T extends JsonObject> {
  code: string
  signingSecret: string
  eventType: string
  schema: Schema
  receipts: Receipt[]
  receive: (event: CloudEvent<T>) => string
}

export async function startWebhook<T extends JsonObject>(options: WebhookOptions<T>) {
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'POST' || req.url !== '/events') {
      res.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const bytes = Buffer.concat(chunks)
    const rawBody = bytes.toString('utf8')
    const timestamp = req.headers['x-hrmc-timestamp']
    const signature = req.headers['x-hrmc-signature']
    if (!isUtf8(bytes) || typeof timestamp !== 'string' || typeof signature !== 'string' ||
      !verifySignature(options.signingSecret, timestamp, signature, rawBody)) {
      res.writeHead(401).end('Unauthorized')
      return
    }
    const event = parseCloudEvent(rawBody)
    const deliveryId = req.headers['x-hrmc-delivery-id']
    if (typeof deliveryId !== 'string' || event.type !== options.eventType ||
      !validatePayload(options.schema, event.data, 'STRICT').allowed) {
      res.writeHead(400).end('事件与订阅契约不符')
      return
    }
    const action = options.receive(event as CloudEvent<T>)
    options.receipts.push({ eventId: event.id, traceId: event.traceid, consumerCode: options.code,
      deliveryId, signatureVerified: true, action })
    res.writeHead(202).end('Accepted')
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch((error: Error) => res.writeHead(400).end(error.message))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/events',
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => err ? reject(err) : resolve())
      server.closeAllConnections()
    }),
  }
}
