// Our own stand-in for the vendor CRM. It imports nothing else of ours on
// purpose: a fake that shares our code cannot disagree with us.
import { createServer, type Server } from 'node:http'
import { createHmac } from 'node:crypto'

export type FakeOptions = {
  maxPerSecond?: number          // default 100, the brief's hard cap
  webhookUrl?: string            // where it posts changes; omit for none
  secret?: string                // signs the webhooks it posts
}

export type FakeRecord = Record<string, string>

export type Webhook = { eventId: string; body: string; signature: string }

export type Fake = {
  url: string
  stop(): Promise<void>
  setDown(down: boolean): void
  failNext(kind: 'temporary' | 'permanent', times: number): void
  /** Salesforce creating a record on its own. Returns the id it minted. */
  createRecord(t: string, fields: FakeRecord, by: string, at: string): string
  edit(t: string, sfId: string, fields: FakeRecord, by: string, at: string): void
  records(): Map<string, FakeRecord>
  callCount(): number
  rejectedCount(): number
  webhooks(): Webhook[]
  flushWebhooks(): Promise<void>
}

/** Salesforce may round to the second. The tie-break in spec §7 exists for this. */
function toSecond(iso: string): string {
  return new Date(iso).toISOString().replace(/\.\d{3}Z$/, '.000Z')
}

export async function startFakeSalesforce(o: FakeOptions): Promise<Fake> {
  const maxPerSecond = o.maxPerSecond ?? 100
  const records = new Map<string, FakeRecord>()
  const meta = new Map<string, { type: string; changedAt: string; changedBy: string }>()
  const byReference = new Map<string, string>()      // "type:reference" -> salesforce id
  const sent: Webhook[] = []
  const inFlight: Promise<unknown>[] = []

  let nextId = 1
  let down = false
  let calls = 0
  let rejected = 0
  let windowSecond = 0
  let windowCount = 0
  let forced: { kind: 'temporary' | 'permanent'; times: number } | null = null

  function post(
    type: string, sfId: string, fields: FakeRecord, by: string, at: string,
    reference?: string,
  ): void {
    const eventId = `evt-${sent.length + 1}`
    // The brief's wire format, names and all. On a create the echo carries back
    // the reference we supplied (A-6): without it the echo of our own create
    // cannot be told from a record we have never seen, and we make a duplicate.
    const body = JSON.stringify({
      eventId, recordId: sfId, objectType: type, occurredAt: toSecond(at),
      changedBy: by, changedFields: fields,
      ...(reference === undefined ? {} : { reference: String(reference) }),
    })
    const signature = o.secret ? createHmac('sha256', o.secret).update(body).digest('hex') : ''
    sent.push({ eventId, body, signature })
    if (!o.webhookUrl) return
    inFlight.push(
      fetch(o.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': signature },
        body,
      }).catch(() => { /* Salesforce gives up quietly; that is the whole point of §10 */ }),
    )
  }

  const server: Server = createServer((req, res) => {
    if (down) { req.socket.destroy(); return }

    calls += 1
    const second = Math.floor(Date.now() / 1000)
    if (second !== windowSecond) { windowSecond = second; windowCount = 0 }
    windowCount += 1
    if (windowCount > maxPerSecond) {
      rejected += 1
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'too many requests' }))
      return
    }

    if (forced && forced.times > 0) {
      forced.times -= 1
      const permanent = forced.kind === 'permanent'
      res.writeHead(permanent ? 422 : 503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: permanent ? 'validation failed' : 'server busy' }))
      return
    }

    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x')
      const send = (code: number, payload: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }

      // GET /changed-since?since=...&cursor=...   (assumption A-3)
      if (req.method === 'GET' && url.pathname === '/changed-since') {
        const since = url.searchParams.get('since') ?? ''
        const from = Number(url.searchParams.get('cursor') ?? 0)
        const all = [...records.entries()]
          .filter(([id]) => meta.get(id)!.changedAt > since)
          .sort((a, b) => (meta.get(a[0])!.changedAt < meta.get(b[0])!.changedAt ? -1 : 1))
        const page = all.slice(from, from + 200)
        // A-3b: whole records, ONE record-level time, no per-field history.
        return send(200, {
          records: page.map(([id, fields]) => ({
            type: meta.get(id)!.type, id, fields,
            changedAt: meta.get(id)!.changedAt, changedBy: meta.get(id)!.changedBy,
          })),
          cursor: from + 200 < all.length ? String(from + 200) : undefined,
        })
      }

      const createMatch = req.method === 'POST' && /^\/records\/(\w+)$/.exec(url.pathname)
      if (createMatch) {
        const type = createMatch[1]
        const { reference, fields, changedBy, occurredAt } = JSON.parse(raw || '{}')
        const key = `${type}:${reference}`
        const existing = byReference.get(key)
        // The expected answer when a create succeeded but its response was lost.
        if (existing) return send(409, { id: existing })

        const id = `SF-${nextId++}`
        byReference.set(key, id)
        records.set(id, { ...fields })
        const at = occurredAt ?? new Date().toISOString()
        meta.set(id, { type, changedAt: at, changedBy: changedBy ?? 'integration' })
        post(type, id, { ...fields }, changedBy ?? 'integration', at, reference)
        return send(201, { id })
      }

      const updateMatch = req.method === 'PATCH' && /^\/records\/(\w+)\/([\w-]+)$/.exec(url.pathname)
      if (updateMatch) {
        const [, type, id] = updateMatch
        if (!records.has(id)) return send(404, { error: 'no such record' })
        const { fields, changedBy, occurredAt } = JSON.parse(raw || '{}')
        records.set(id, { ...records.get(id)!, ...fields })
        const at = occurredAt ?? new Date().toISOString()
        meta.set(id, { type, changedAt: at, changedBy: changedBy ?? 'integration' })
        post(type, id, { ...fields }, changedBy ?? 'integration', at)
        return send(200, { id })
      }

      send(404, { error: 'no such endpoint' })
    })
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port

  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => new Promise<void>((r) => {
      // Node's fetch keeps connections alive, so close() alone never resolves.
      server.closeAllConnections()
      server.close(() => r())
    }),
    setDown: (d) => { down = d },
    failNext: (kind, times) => { forced = { kind, times } },
    createRecord(type, fields, by, at) {
      // No reference: this record is not an echo of anything we sent.
      const id = `SF-${nextId++}`
      records.set(id, { ...fields })
      meta.set(id, { type, changedAt: at, changedBy: by })
      post(type, id, { ...fields }, by, at)
      return id
    },
    edit(type, sfId, fields, by, at) {
      if (!records.has(sfId)) throw new Error(`fake: no record ${sfId}`)
      records.set(sfId, { ...records.get(sfId)!, ...fields })
      meta.set(sfId, { type, changedAt: at, changedBy: by })
      post(type, sfId, fields, by, at)
    },
    records: () => records,
    callCount: () => calls,
    rejectedCount: () => rejected,
    webhooks: () => sent,
    flushWebhooks: async () => { await Promise.all(inFlight) },
  }
}
