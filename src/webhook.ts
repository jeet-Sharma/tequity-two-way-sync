import { createServer, type Server } from 'node:http'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { normalizeEvent } from './inbound.ts'

// Watched, not paged (spec §11): either someone is probing our public endpoint,
// or the client rotated the secret.
let badSignatures = 0
export function badSignatureCount(): number { return badSignatures }
export function resetCounters(): void { badSignatures = 0 }

/** Constant-time compare. A plain === leaks the secret one byte at a time. */
export function verifySignature(secret: string, rawBody: string, header: string): boolean {
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  let given: Buffer
  try { given = Buffer.from(header ?? '', 'hex') } catch { return false }
  if (given.length !== expected.length) return false
  return timingSafeEqual(given, expected)
}

/** Parsed and in one shape, or null. Accepts the brief's names and our own. */
function readEvent(raw: string) {
  let parsed: any
  try { parsed = JSON.parse(raw) } catch { return null }
  return normalizeEvent(parsed)
}

/**
 * The front door does four things and no more: check the signature, check the
 * shape, store the body exactly as it arrived, reply 200. Nothing is applied on
 * the request thread — a slow reply is how webhooks get lost (spec §5).
 */
export function startWebhookServer(db: any, secret: string, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.startsWith('/webhook')) {
      res.writeHead(404).end()
      return
    }
    // Decode as one stream, not chunk by chunk: a character whose bytes are
    // split across two TCP reads would otherwise become U+FFFD, the signature
    // would fail, and a genuine change would be lost behind a 401.
    req.setEncoding('utf8')
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      if (!verifySignature(secret, raw, req.headers['x-signature'] as string)) {
        badSignatures += 1
        res.writeHead(401).end()
        return
      }
      const event = readEvent(raw)
      if (!event) { res.writeHead(400).end(); return }

      const eventId = event.eventId
      try {
        db.prepare(
          `INSERT INTO inbound_events (event_id, received_at, raw_body, status, attempts, next_attempt_at)
           VALUES (?, ?, ?, 'stored', 0, NULL)`,
        ).run(eventId, new Date().toISOString(), raw)
        // next_attempt_at NULL means "due now". Only a retry puts a real time
        // there, so the processor's clock never has to match the front door's.
      } catch (e: any) {
        // A repeat is caught by the primary key and discarded here, before any
        // business logic runs. We still answer 200: a 409 would make Salesforce
        // retry a message we already have.
        if (!/UNIQUE|PRIMARY/i.test(String(e?.message))) throw e
      }
      res.writeHead(200).end()
    })
  })
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)))
}
