export type Json = string | number | boolean | null | Json[] | JsonObject
export interface JsonObject {
  [key: string]: Json
}
export interface Schema {
  type?: string
  title?: string
  description?: string
  properties?: Record<string, Schema>
  items?: Schema
  required?: string[]
  enum?: (string | number | boolean)[]
  format?: string
  minimum?: number
  maximum?: number
  minItems?: number
  minLength?: number
  default?: Json
  'x-pii'?: boolean
  [keyword: string]: unknown
}
export type SourcePlugin = 'http_push' | 'feishu_ws' | 'kafka_consumer' | 'mcp'
export type SinkPlugin = 'webhook' | 'feishu_bot' | 'kafka_producer'
export interface EventSource {
  id: string
  code: string
  name: string
  sourceKind: 'SYSTEM' | 'SAAS' | 'AGENT' | 'MQ'
  pluginType: SourcePlugin
  status: 'ENABLED' | 'DISABLED' | 'ERROR'
  config: JsonObject
  lastHealthCheckAt?: string
  apiKeyPrefix?: string
}
export type ValidationMode = 'STRICT' | 'WARN' | 'NONE'
export interface SchemaVersion {
  version: string
  jsonSchema: Schema
  fieldSemantics: Record<string, { pii: boolean; description?: string }>
  samplePayload: JsonObject
  createdAt: string
  changelog: string
}
export interface EventDefinition {
  id: string
  eventType: string
  name: string
  description: string
  category: string
  sourceCode: string
  activeSchemaVersion: string
  versions: SchemaVersion[]
  validationMode: ValidationMode
  sensitivityLevel: 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL'
  maxHops: number
  dedupWindowSeconds: number
  status: 'ACTIVE' | 'DRAFT' | 'DEPRECATED'
}
export const scopes = ['catalog:read', 'event:publish', 'history:read', 'delivery:callback'] as const
export type Scope = (typeof scopes)[number]
export interface Consumer {
  id: string
  code: string
  name: string
  consumerType: 'AGENT' | 'SYSTEM' | 'BOT'
  ownerName: string
  ownerContact: string
  rateLimitPerMin: number
  mcpScopes: Scope[]
  status: 'ACTIVE' | 'SUSPENDED'
  mcpKeyPrefix: string
  signingSecretPrefix: string
}
export interface TransformRule {
  mode: 'NONE' | 'ALLOWLIST' | 'REDACT'
  includeFields?: string[]
  redactFields?: string[]
}
export interface DigestConfig {
  windowType: 'INTERVAL' | 'CRON'
  intervalSeconds: number
  cron: string
  groupBy: string
  maxBatchSize: number
}
export interface Subscription {
  id: string
  name: string
  consumerCode: string
  eventType: string
  sinkType: SinkPlugin
  sinkConfig: JsonObject
  filterExpr: string
  transformRule: TransformRule
  deliveryMode: 'REALTIME' | 'DIGEST'
  digestConfig?: DigestConfig
  retryPolicy: { maxAttempts: number; initialDelaySec: number; timeoutMs: number; backoffMultiplier: number }
  shadowMode: boolean
  status: 'ACTIVE' | 'PAUSED' | 'PENDING_APPROVAL' | 'REJECTED'
}
export interface ValidationIssue {
  path: string
  keyword: string
  message: string
}
export interface ValidationResult {
  status: 'VALID' | 'WARNED' | 'SKIPPED' | 'INVALID'
  allowed: boolean
  errors: ValidationIssue[]
}
export interface PublishRequest {
  eventType: string
  data: JsonObject
  schemaVersion?: string
  subject?: string
  idempotencyKey?: string
  causationId?: string
  correlationId?: string
  occurredAt?: string
}
export interface PublishResult {
  eventId: string
  correlationId: string
  hopCount: number
  deduplicated: boolean
  validationStatus: ValidationResult['status']
  matchedSubscriptions: number
}
export interface EventInstance extends PublishRequest {
  id: string
  sourceCode: string
  hopCount: number
  correlationId: string
  schemaVersion: string
  occurredAt: string
  receivedAt: string
  validationStatus: ValidationResult['status']
  validationErrors: ValidationIssue[]
  isReplay: boolean
  replayedFromEventId?: string
}
export interface DeliveryAttempt {
  attemptNo: number
  httpStatus: number
  responseBody: string
  latencyMs: number
  attemptedAt: string
}
export type CallbackStatus = 'NONE' | 'ACCEPTED' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED'
export interface Delivery {
  id: string
  subscriptionId: string
  consumerCode: string
  eventIds: string[]
  digestBatchId?: string
  deliveryMode: Subscription['deliveryMode']
  isShadow: boolean
  deliveryStatus: 'PENDING' | 'FILTERED_OUT' | 'DELIVERED' | 'RETRYING' | 'FAILED' | 'DLQ'
  callbackStatus: CallbackStatus
  callbackSummary?: JsonObject
  callbackReceivedAt?: string
  deliveredPayloadSnapshot?: JsonObject
  attempts: DeliveryAttempt[]
  lastError?: string
  createdAt: string
}
export interface DigestBatch {
  id: string
  subscriptionId: string
  groupKey: string
  windowStart: string
  windowEnd: string
  eventIds: string[]
  status: 'OPEN' | 'DELIVERED'
}
export interface AuditLog {
  id: string
  actor: string
  action: string
  createdAt: string
  result: string
}
export interface RuntimeState {
  sources: EventSource[]
  definitions: EventDefinition[]
  consumers: Consumer[]
  subscriptions: Subscription[]
  instances: EventInstance[]
  deliveries: Delivery[]
  batches: DigestBatch[]
  auditLogs: AuditLog[]
}
export const toolScopes = {
  list_event_catalog: 'catalog:read',
  get_event_schema: 'catalog:read',
  publish_event: 'event:publish',
  query_event_history: 'history:read',
  report_delivery_result: 'delivery:callback',
} as const
export type ToolName = keyof typeof toolScopes
export interface RoutePreview {
  subscriptionId: string
  consumerCode: string
  matched: boolean
  reason: string
  outbound?: JsonObject
}
export interface Preview {
  validation: ValidationResult
  routes: RoutePreview[]
}
export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown
  ) {
    super(message)
  }
}
export function activeVersion(
  definition: EventDefinition,
  version = definition.activeSchemaVersion
): SchemaVersion {
  const schema = definition.versions.find((item) => item.version === version)
  if (!schema) throw new DomainError('SCHEMA_NOT_FOUND', '找不到参数版本 ' + version)
  return schema
}
export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
