import type {
  Consumer,
  Delivery,
  EventDefinition,
  EventInstance,
  EventSource,
  JsonObject,
  Preview,
  PublishRequest,
  PublishResult,
  RuntimeState,
  Schema,
  Subscription,
  ToolName,
  TransformRule,
} from './types'

export type DefinitionInput = Pick<
  EventDefinition,
  'eventType' | 'name' | 'sourceCode' | 'category' | 'validationMode' | 'description' | 'sensitivityLevel'
>
export type CredentialKind = 'source' | 'mcp' | 'signing'
export type SubscriptionAction = 'approve' | 'reject' | 'pause' | 'resume'
export interface ApiFailure {
  error: { code: string; message: string; details?: unknown; requestId: string }
}
export type BatchPublishResult = ({ ok: true; result: PublishResult } | ({ ok: false } & ApiFailure))[]
export interface TraceResponse {
  correlationId: string
  instances: EventInstance[]
  deliveries: Delivery[]
}
export interface CallbackRequest {
  status: 'PROCESSING' | 'SUCCEEDED' | 'FAILED'
  summary?: JsonObject
}
export interface CallbackResult {
  deliveryId: string
  callbackStatus: CallbackRequest['status']
}

// The browser adapter maintains the same normalized read cache for every page.
// Mutations are asynchronous so the transport can be replaced by REST/MCP.
export interface ApiClient {
  getSnapshot(): RuntimeState
  subscribe(listener: () => void): () => void
  reset(): Promise<void>
  saveSource(input: EventSource): Promise<string | undefined>
  deleteSource(code: string): Promise<void>
  toggleSource(code: string): Promise<void>
  testSource(code: string): Promise<string>
  rotateKey(code: string, kind: CredentialKind): Promise<string>
  saveDefinition(input: DefinitionInput): Promise<void>
  publishVersion(type: string, schema: Schema, sample: JsonObject, changelog: string): Promise<string>
  dryRun(input: PublishRequest): Promise<Preview>
  publishEvent(input: PublishRequest): Promise<PublishResult>
  publishBatch(events: PublishRequest[]): Promise<BatchPublishResult>
  saveConsumer(input: Consumer): Promise<void>
  saveSubscription(input: Subscription): Promise<void>
  transitionSubscription(id: string, action: SubscriptionAction): Promise<void>
  previewFilter(
    expr: string,
    rule: TransformRule,
    sample: JsonObject
  ): Promise<{ matched: boolean; outbound: JsonObject }>
  getTrace(eventId: string): Promise<TraceResponse>
  retry(ids: string[]): Promise<number>
  replay(ids: string[], shadow: boolean, target?: string): Promise<PublishResult[]>
  callTool(actor: string, tool: ToolName, args: JsonObject): Promise<unknown>
  readResource(actor: string, uri: string): Promise<unknown>
}
