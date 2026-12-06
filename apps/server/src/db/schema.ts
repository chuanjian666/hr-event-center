import { sql } from 'drizzle-orm'
import { pgTable, uuid, varchar, text, jsonb, integer, timestamp, boolean, bigserial, check, index, uniqueIndex, unique, type AnyPgColumn } from 'drizzle-orm/pg-core'
import type { JsonObject, Schema, ValidationIssue, EventSource, EventDefinition, EventInstance, Subscription, Delivery, Consumer } from '@hrmc/shared'

export const eventSources = pgTable('event_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: varchar('code', { length: 64 }).notNull().unique(),
  name: varchar('name', { length: 128 }).notNull(),
  description: text('description').notNull().default(''),
  sourceKind: varchar('source_kind', { length: 24 }).$type<EventSource['sourceKind']>().notNull(),
  pluginType: varchar('plugin_type', { length: 64 }).notNull(),
  configPublic: jsonb('config_public').$type<JsonObject>().notNull().default(sql`'{}'::jsonb`),
  configEncrypted: text('config_encrypted'),
  apiKeyHash: varchar('api_key_hash', { length: 128 }),
  apiKeyPrefix: varchar('api_key_prefix', { length: 16 }),
  inboundSigningSecretEnc: text('inbound_signing_secret_enc'),
  status: varchar('status', { length: 24 }).$type<EventSource['status']>().notNull().default('ENABLED'),
  lastError: text('last_error'),
  createdBy: varchar('created_by', { length: 64 }).notNull().default('system'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, t => [
  check('event_sources_source_kind_check', sql`${t.sourceKind} IN ('SERVICE', 'SAAS', 'AGENT')`),
  check('event_sources_status_check', sql`${t.status} IN ('ENABLED', 'DISABLED', 'ERROR')`),
  index('idx_event_sources_plugin_status').on(t.pluginType, t.status),
])

export const eventDefinitions = pgTable('event_definitions', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventType: varchar('event_type', { length: 128 }).notNull().unique(),
  name: varchar('name', { length: 128 }).notNull(),
  description: text('description').notNull().default(''),
  category: varchar('category', { length: 64 }).notNull(),
  sourceId: uuid('source_id').references(() => eventSources.id, { onDelete: 'restrict' }),
  activeSchemaVersion: varchar('active_schema_version', { length: 32 }).notNull().default('v1'),
  validationMode: varchar('validation_mode', { length: 16 }).$type<EventDefinition['validationMode']>().notNull().default('STRICT'),
  dedupWindowSeconds: integer('dedup_window_seconds').notNull().default(86400),
  retentionDays: integer('retention_days').notNull().default(7),
  maxHops: integer('max_hops').notNull().default(5),
  status: varchar('status', { length: 24 }).$type<EventDefinition['status']>().notNull().default('ACTIVE'),
  createdBy: varchar('created_by', { length: 64 }).notNull().default('system'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, t => [
  check('event_definitions_validation_mode_check', sql`${t.validationMode} IN ('STRICT', 'WARN', 'NONE')`),
  check('event_definitions_dedup_window_seconds_check', sql`${t.dedupWindowSeconds} >= 0`),
  check('event_definitions_retention_days_check', sql`${t.retentionDays} >= 1`),
  check('event_definitions_max_hops_check', sql`${t.maxHops} BETWEEN 1 AND 20`),
  check('event_definitions_status_check', sql`${t.status} IN ('DRAFT', 'ACTIVE', 'DEPRECATED')`),
  index('idx_event_definitions_category_status').on(t.category, t.status),
  index('idx_event_definitions_source_id').on(t.sourceId),
])

export const eventSchemaVersions = pgTable('event_schema_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').notNull().references(() => eventDefinitions.id, { onDelete: 'cascade' }),
  version: varchar('version', { length: 32 }).notNull(),
  jsonSchema: jsonb('json_schema').$type<Schema>().notNull(),
  samplePayload: jsonb('sample_payload').$type<JsonObject>().notNull().default(sql`'{}'::jsonb`),
  changelog: text('changelog').notNull().default(''),
  createdBy: varchar('created_by', { length: 64 }).notNull().default('system'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, t => [
  unique().on(t.eventId, t.version),
])

export const eventConsumers = pgTable('event_consumers', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: varchar('code', { length: 64 }).notNull().unique(),
  name: varchar('name', { length: 128 }).notNull(),
  description: text('description').notNull().default(''),
  consumerType: varchar('consumer_type', { length: 24 }).$type<Consumer['consumerType']>().notNull(),
  ownerName: varchar('owner_name', { length: 64 }).notNull().default(''),
  ownerContact: varchar('owner_contact', { length: 128 }).notNull().default(''),
  signingSecretEncrypted: text('signing_secret_encrypted').notNull(),
  mcpApiKeyHash: varchar('mcp_api_key_hash', { length: 128 }),
  mcpApiKeyPrefix: varchar('mcp_api_key_prefix', { length: 16 }),
  mcpScopes: text('mcp_scopes').array().$type<Consumer['mcpScopes']>().notNull().default(sql`ARRAY[]::TEXT[]`),
  rateLimitPerMin: integer('rate_limit_per_min').notNull().default(120),
  status: varchar('status', { length: 24 }).$type<Consumer['status']>().notNull().default('ACTIVE'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, t => [
  check('event_consumers_consumer_type_check', sql`${t.consumerType} IN ('AGENT', 'SERVICE')`),
  check('event_consumers_rate_limit_per_min_check', sql`${t.rateLimitPerMin} > 0`),
  check('event_consumers_status_check', sql`${t.status} IN ('ACTIVE', 'SUSPENDED')`),
  index('idx_event_consumers_type_status').on(t.consumerType, t.status),
])

export const eventSubscriptions = pgTable('event_subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  consumerId: uuid('consumer_id').notNull().references(() => eventConsumers.id, { onDelete: 'cascade' }),
  eventId: uuid('event_id').notNull().references(() => eventDefinitions.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 128 }).notNull(),
  description: text('description').notNull().default(''),
  sinkType: varchar('sink_type', { length: 64 }).notNull().default('webhook'),
  sinkConfigPublic: jsonb('sink_config_public').$type<JsonObject>().notNull().default(sql`'{}'::jsonb`),
  sinkConfigEncrypted: text('sink_config_encrypted'),
  filterExpr: text('filter_expr'),
  retryPolicy: jsonb('retry_policy').$type<Subscription['retryPolicy']>().notNull().default(sql`'{"maxAttempts":5,"initialDelaySec":10,"backoffMultiplier":3,"timeoutMs":8000}'::jsonb`),
  status: varchar('status', { length: 24 }).$type<Subscription['status']>().notNull().default('ACTIVE'),
  approvedBy: varchar('approved_by', { length: 64 }),
  approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'string' }),
  createdBy: varchar('created_by', { length: 64 }).notNull().default('system'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, t => [
  check('event_subscriptions_sink_type_check', sql`${t.sinkType} IN ('webhook')`),
  check('event_subscriptions_status_check', sql`${t.status} IN ('PENDING_APPROVAL', 'ACTIVE', 'PAUSED', 'REJECTED')`),
  index('idx_subscriptions_event_active').on(t.eventId).where(sql`${t.status} = 'ACTIVE'`),
  index('idx_subscriptions_consumer').on(t.consumerId, t.status),
])

export const eventInstances = pgTable('event_instances', {
  id: varchar('id', { length: 64 }).primaryKey(),
  eventId: uuid('event_id').notNull().references(() => eventDefinitions.id),
  eventType: varchar('event_type', { length: 128 }).notNull(),
  schemaVersion: varchar('schema_version', { length: 32 }).notNull(),
  sourceId: uuid('source_id').notNull().references(() => eventSources.id),
  sourceCode: varchar('source_code', { length: 64 }).notNull(),
  subject: varchar('subject', { length: 255 }),
  traceId: varchar('trace_id', { length: 64 }).notNull(),
  parentId: varchar('parent_id', { length: 64 }).references((): AnyPgColumn => eventInstances.id, { onDelete: 'set null' }),
  hopCount: integer('hop_count').notNull().default(0),
  idempotencyKey: varchar('idempotency_key', { length: 255 }),
  payload: jsonb('payload').$type<JsonObject>().notNull(),
  extensions: jsonb('extensions').$type<JsonObject>().notNull().default(sql`'{}'::jsonb`),
  validationStatus: varchar('validation_status', { length: 16 }).$type<EventInstance['validationStatus']>().notNull().default('VALID'),
  validationErrors: jsonb('validation_errors').$type<ValidationIssue[]>(),
  isReplay: boolean('is_replay').notNull().default(false),
  replayedFromEventId: varchar('replayed_from_event_id', { length: 64 }).references((): AnyPgColumn => eventInstances.id, { onDelete: 'set null' }),
  occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'string' }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, t => [
  check('event_instances_hop_count_check', sql`${t.hopCount} >= 0`),
  check('event_instances_validation_status_check', sql`${t.validationStatus} IN ('VALID', 'WARNED', 'SKIPPED')`),
  uniqueIndex('uq_event_instances_idempotency').on(t.sourceCode, t.eventType, t.idempotencyKey).where(sql`${t.idempotencyKey} IS NOT NULL AND ${t.isReplay} = FALSE`),
  index('idx_event_instances_type_received').on(t.eventType, t.receivedAt.desc()),
  index('idx_event_instances_event_received').on(t.eventId, t.receivedAt.asc()),
  index('idx_event_instances_trace').on(t.traceId, t.receivedAt.asc()),
  index('idx_event_instances_subject').on(t.subject, t.receivedAt.desc()).where(sql`${t.subject} IS NOT NULL`),
  index('idx_event_instances_payload_gin').using('gin', t.payload.op('jsonb_path_ops')),
])

export const eventDeliveries = pgTable('event_deliveries', {
  id: varchar('id', { length: 64 }).primaryKey(),
  subscriptionId: uuid('subscription_id').notNull().references(() => eventSubscriptions.id, { onDelete: 'cascade' }),
  eventInstanceId: varchar('event_instance_id', { length: 64 }).notNull().references(() => eventInstances.id, { onDelete: 'cascade' }),
  deliveryStatus: varchar('delivery_status', { length: 24 }).$type<Delivery['deliveryStatus']>().notNull().default('PENDING'),
  deliveredPayloadSnapshot: jsonb('delivered_payload_snapshot').$type<JsonObject>(),
  attemptCount: integer('attempt_count').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(5),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true, mode: 'string' }),
  lastHttpStatus: integer('last_http_status'),
  lastError: text('last_error'),
  lastLatencyMs: integer('last_latency_ms'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, t => [
  check('event_deliveries_delivery_status_check', sql`${t.deliveryStatus} IN ('PENDING', 'FILTERED_OUT', 'DELIVERED', 'RETRYING', 'FAILED', 'DLQ')`),
  index('idx_deliveries_event').on(t.eventInstanceId),
  index('idx_deliveries_sub_status').on(t.subscriptionId, t.deliveryStatus, t.createdAt.desc()),
  index('idx_deliveries_dlq').on(t.createdAt.desc()).where(sql`${t.deliveryStatus} = 'DLQ'`),
])

export const eventDeliveryAttempts = pgTable('event_delivery_attempts', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  deliveryId: varchar('delivery_id', { length: 64 }).notNull().references(() => eventDeliveries.id, { onDelete: 'cascade' }),
  attemptNo: integer('attempt_no').notNull(),
  httpStatus: integer('http_status'),
  responseBody: text('response_body'),
  errorMessage: text('error_message'),
  latencyMs: integer('latency_ms').notNull().default(0),
  attemptedAt: timestamp('attempted_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, t => [
  index('idx_delivery_attempts_delivery').on(t.deliveryId, t.attemptNo),
])

export const auditLogs = pgTable('audit_logs', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  actor: varchar('actor', { length: 128 }).notNull(),
  action: varchar('action', { length: 64 }).notNull(),
  resourceType: varchar('resource_type', { length: 64 }).notNull(),
  resourceId: varchar('resource_id', { length: 128 }).notNull(),
  diff: jsonb('diff').$type<JsonObject>().notNull().default(sql`'{}'::jsonb`),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, t => [
  index('idx_audit_logs_resource').on(t.resourceType, t.resourceId, t.createdAt.desc()),
])
