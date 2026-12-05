import {
  DomainError, type ApiClient, type BatchPublishResult, type Consumer, type CredentialKind, type DefinitionInput,
  type EventSource, type JsonObject, type Preview, type PublishRequest, type PublishResult, type RuntimeState,
  type Schema, type SourcePlugin, type Subscription, type SubscriptionAction, type ToolName, type TraceResponse,
} from '@hrmc/shared'

const tokenKey = 'hrmc.adminToken'
type Meta = { supportedSourcePlugins: SourcePlugin[]; adminAuthRequired: boolean }
export class HttpApiClient implements ApiClient {
  private state: RuntimeState = { sources: [], definitions: [], subscriptions: [], consumers: [], instances: [], deliveries: [], auditLogs: [] }
  private listeners = new Set<() => void>()
  private generation = 0
  private timer?: ReturnType<typeof setTimeout>
  private auth?: { promise: Promise<string | null>; finish: (token: string | null) => void }
  private authListener?: () => void
  meta: Meta = { supportedSourcePlugins: ['http_push', 'mcp'], adminAuthRequired: false }
  error = ''
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  onAuthRequired(listener: () => void) {
    this.authListener = listener
    if (this.auth) listener()
    return () => { this.authListener = undefined }
  }
  setToken(token: string | null) {
    if (token) sessionStorage.setItem(tokenKey, token)
    else sessionStorage.removeItem(tokenKey)
    this.auth?.finish(token)
    this.auth = undefined
  }
  private promptToken() {
    if (!this.auth) {
      let finish!: (value: string | null) => void
      const promise = new Promise<string | null>(resolve => { finish = resolve })
      this.auth = { promise, finish }
      this.authListener?.()
      return promise
    }
    return this.auth.promise
  }
  private async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    for (;;) {
      const token = sessionStorage.getItem(tokenKey)
      const headers: Record<string, string> = {}
      if (token) headers.Authorization = 'Bearer ' + token
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      const response = await fetch('/api/v1' + path, { method, headers, body: JSON.stringify(body), cache: 'no-store' })
      const text = await response.text()
      let shouldPrompt = false
      if (response.status === 401) {
        const storedToken = sessionStorage.getItem(tokenKey)
        if (storedToken && storedToken !== token) continue
        shouldPrompt = storedToken === token || !!this.auth
        sessionStorage.removeItem(tokenKey)
      }
      if (response.ok && !text.trim()) return undefined as T
      let value
      try {
        value = JSON.parse(text)
      } catch {
        throw new DomainError('HTTP_ERROR', '服务不可用（HTTP ' + response.status + '）')
      }
      if (response.ok) return value as T
      if (shouldPrompt && await this.promptToken()) continue
      throw new DomainError(value?.error?.code ?? 'HTTP_ERROR', value?.error?.message ?? '请求失败', value?.error?.details)
    }
  }
  refresh = async () => {
    const generation = ++this.generation
    let poll = true
    clearTimeout(this.timer)
    try {
      const { state, meta } = await this.request<{ state: RuntimeState; meta: Meta }>('/bootstrap')
      if (generation !== this.generation) return
      this.state = state
      this.meta = meta
      this.error = ''
    } catch (error) {
      if (generation !== this.generation) return
      poll = !(error instanceof DomainError && error.code === 'UNAUTHORIZED')
      this.error = error instanceof Error ? error.message : '加载服务数据失败'
      throw error
    } finally {
      if (generation === this.generation) {
        this.listeners.forEach(listener => listener())
        if (poll && !this.auth && this.state.deliveries.some(d => ['PENDING', 'RETRYING'].includes(d.deliveryStatus))) {
          this.timer = setTimeout(() => { void this.refresh().catch(() => {}) }, 2000)
        }
      }
    }
  }
  reset = this.refresh
  private async mutate<T>(path: string, body?: unknown, method = 'POST') {
    const value = await this.request<T>(path, method, body)
    // A completed write (especially a one-time credential) survives refresh failures.
    await this.refresh().catch(() => {})
    return value
  }
  private findId(rows: { id: string; code: string }[], code: string) {
    const row = rows.find(item => item.code === code)
    if (!row) throw new DomainError('NOT_FOUND', '找不到编码 ' + code)
    return row.id
  }
  private eventPath(eventType: string) {
    const def = this.state.definitions.find(d => d.eventType === eventType)
    if (!def) throw new DomainError('NOT_FOUND', '找不到事件类型 ' + eventType)
    return '/events/' + def.id
  }
  async saveSource(input: EventSource) {
    const result = await this.mutate<{ apiKey?: string }>(input.id ? '/sources/' + input.id : '/sources', input, input.id ? 'PATCH' : 'POST')
    return result.apiKey
  }
  async toggleSource(code: string) { await this.mutate('/sources/' + this.findId(this.state.sources, code) + '/toggle') }
  async deleteSource(code: string) { await this.mutate('/sources/' + this.findId(this.state.sources, code), undefined, 'DELETE') }
  async rotateKey(code: string, kind: CredentialKind) {
    if (kind === 'source') return (await this.mutate<{ apiKey: string }>('/sources/' + this.findId(this.state.sources, code) + '/rotate-key')).apiKey
    return (await this.mutate<{ secret: string }>('/consumers/' + this.findId(this.state.consumers, code) + '/rotate-secret', { kind })).secret
  }
  async saveDefinition(input: DefinitionInput) {
    const old = this.state.definitions.find(d => d.eventType === input.eventType)
    await this.mutate(old ? '/events/' + old.id : '/events', input, old ? 'PATCH' : 'POST')
  }
  async publishVersion(type: string, jsonSchema: Schema, samplePayload: JsonObject, changelog: string) {
    return (await this.mutate<{ version: string }>(this.eventPath(type) + '/schemas', { jsonSchema, samplePayload, changelog })).version
  }
  dryRun(input: PublishRequest) { return this.request<Preview>(this.eventPath(input.eventType) + '/playground', 'POST', { ...input, send: false }) }
  async publishEvent(input: PublishRequest) {
    return (await this.mutate<{ publishResult: PublishResult }>(this.eventPath(input.eventType) + '/playground', { ...input, send: true })).publishResult
  }
  async publishBatch(events: PublishRequest[]): Promise<BatchPublishResult> {
    if (events.length > 100) throw new DomainError('BATCH_TOO_LARGE', '每批最多 100 条事件')
    const results: BatchPublishResult = []
    for (const input of events) {
      try {
        const { publishResult } = await this.request<{ publishResult: PublishResult }>(this.eventPath(input.eventType) + '/playground', 'POST', { ...input, send: true })
        results.push({ ok: true, result: publishResult })
      } catch (error) {
        if (!(error instanceof DomainError)) throw error
        results.push({ ok: false, error: { code: error.code, message: error.message, details: error.details, requestId: crypto.randomUUID() } })
      }
    }
    await this.refresh().catch(() => {})
    return results
  }
  async saveConsumer(input: Consumer) { await this.mutate(input.id ? '/consumers/' + input.id : '/consumers', input, input.id ? 'PATCH' : 'POST') }
  async saveSubscription(input: Subscription) { await this.mutate(input.id ? '/subscriptions/' + input.id : '/subscriptions', input, input.id ? 'PATCH' : 'POST') }
  async transitionSubscription(id: string, action: SubscriptionAction) { await this.mutate('/subscriptions/' + id + '/' + action) }
  previewFilter(filterExpr: string, data: JsonObject) { return this.request<{ matched: boolean }>('/subscriptions/preview-filter', 'POST', { filterExpr, data }) }
  getTrace(eventId: string) { return this.request<TraceResponse>('/instances/' + encodeURIComponent(eventId) + '/trace') }
  async retry(ids: string[]) {
    const unique = new Set(ids)
    try { for (const id of unique) await this.request('/deliveries/' + id + '/retry', 'POST') }
    finally { await this.refresh().catch(() => {}) }
    return unique.size
  }
  replay(eventIds: string[], subscriptionId?: string) { return this.mutate<PublishResult[]>('/events/replay', { eventIds, subscriptionId }) }
  private async simulate(path: string, input: object) {
    try {
      return await this.mutate('/mcp/simulate/' + path, input)
    } catch (error) {
      if (error instanceof DomainError && error.code !== 'UNAUTHORIZED') await this.refresh().catch(() => {})
      throw error
    }
  }
  callTool(actor: string, tool: ToolName, args: JsonObject) { return this.simulate('tool', { actor, tool, args }) }
  readResource(actor: string, uri: string) { return this.simulate('resource', { actor, uri }) }
}
