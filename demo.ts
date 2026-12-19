/**
 * The whole story in one command:  node demo.ts
 *
 * It ASSERTS, it does not just print. A demo that prints a happy story while
 * quietly being wrong is worse than no demo, so every section checks what it
 * claims and the process exits 1 on the first thing that is not true.
 */
import { unlinkSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { openDb } from './src/db.ts'
import { getValue, getFieldState, wasSentByUs } from './src/state.ts'
import { savePortalEdit } from './src/portal.ts'
import { applyIncomingField } from './src/inbound.ts'
import { RateLimiter } from './src/ratelimit.ts'
import { Worker, makeHttpSender } from './src/outbound.ts'
import { startWebhookServer, badSignatureCount } from './src/webhook.ts'
import { processStoredEvents, nearMissStaleCount } from './src/processor.ts'
import { runSweep, makeChangedSince } from './src/sweep.ts'
import { startFakeSalesforce } from './src/fake-salesforce.ts'

const SECRET = 'demo-secret'
const T = (s: string) => `2026-12-19T${s}.000Z`
const file = `./demo-${process.pid}.db`

let failures = 0
function check(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`   ${ok ? 'OK  ' : 'FAIL'}  ${label}`)
  if (!ok) console.log(`         expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
const head = (n: number, title: string) => console.log(`\n${n}. ${title}\n${'-'.repeat(68)}`)

async function main(): Promise<void> {
  console.log('Two-way sync — Salesforce (fake) <-> Tequity portal')
  console.log('='.repeat(70))

  let db = openDb(file)
  const limiter = new RateLimiter(80)        // 20% under the brief's 100/sec cap
  const fake = await startFakeSalesforce({ maxPerSecond: 100, secret: SECRET })
  const server = await startWebhookServer(db, SECRET, 0)
  const webhookUrl = `http://127.0.0.1:${(server.address() as any).port}/webhook`
  const worker = () => new Worker(db, makeHttpSender(fake.url), limiter)

  const deliver = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload)
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature': createHmac('sha256', SECRET).update(body).digest('hex'),
      },
      body,
    })
    return res.status
  }

  // ------------------------------------------------------------------
  head(1, "The brief's own story: two people, two fields, same moment")
  // ------------------------------------------------------------------
  db.prepare("INSERT INTO customers (id, salesforce_id, name, created_at, updated_at) VALUES (1,'SF-C1','Acme','T0','T0')").run()

  console.log('   09:00  sales creates Ramesh in Salesforce, city = Delhi, phone = 111')
  // Salesforce really creates it, and really posts the webhook. We have never
  // seen this record, so the inbound path has to create our side of it.
  const sfId = fake.createRecord(
    'contact', { full_name: 'Ramesh', city: 'Delhi', phone: '111' },
    'sales@vendor.com', T('09:00:00'),
  )
  await deliver(JSON.parse(fake.webhooks().at(-1)!.body))
  processStoredEvents(db, 50, T('09:00:02'))
  check('we now hold the record Salesforce made', getValue(db, 'contact', 1, 'full_name'), 'Ramesh')
  check('linked by its Salesforce id',
    db.prepare('SELECT salesforce_id FROM contacts WHERE id=1').get().salesforce_id, sfId)

  console.log('   10:00  finance corrects the city to Noida in the portal')
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'finance@client', T('10:00:00'))
  await worker().tick(T('10:00:01'))

  console.log('   10:00  at the same moment, sales changes the phone to 222 in Salesforce')
  await deliver({
    eventId: 'evt-phone', objectType: 'Contact', recordId: sfId,
    changedFields: { phone: '222' }, changedBy: 'sales@vendor.com', occurredAt: T('10:00:00'),
  })
  processStoredEvents(db, 50, T('10:00:02'))

  check('finance keeps the city', getValue(db, 'contact', 1, 'city'), 'Noida')
  check('sales keeps the phone', getValue(db, 'contact', 1, 'phone'), '222')
  check('and the city still says who set it',
    getFieldState(db, 'contact', 1, 'city')!.changed_by, 'finance@client')
  console.log('   Both edits survive, because the conflict is settled field by field.')

  // ------------------------------------------------------------------
  head(2, 'The same webhook twice')
  // ------------------------------------------------------------------
  const dup = {
    eventId: 'evt-dup', recordType: 'contact', recordId: 'SF-1',
    fields: { email: 'ramesh@acme.com' }, changedBy: 'sales@vendor.com',
    occurredAt: T('10:05:00'),
  }
  check('first delivery acked', await deliver(dup), 200)
  check('second delivery also acked', await deliver(dup), 200)
  const stored = db.prepare("SELECT count(*) AS c FROM inbound_events WHERE event_id='evt-dup'").get()
  check('stored once', stored.c, 1)
  const before = db.prepare("SELECT count(*) AS c FROM field_history WHERE field_name='email'").get().c
  processStoredEvents(db, 50, T('10:05:01'))
  const after = db.prepare("SELECT count(*) AS c FROM field_history WHERE field_name='email'").get().c
  check('applied once', after - before, 1)

  // ------------------------------------------------------------------
  head(3, 'An older webhook arriving after a newer one')
  // ------------------------------------------------------------------
  await deliver({
    eventId: 'evt-new', recordType: 'contact', recordId: 'SF-1',
    fields: { phone: '444' }, changedBy: 'sales@vendor.com', occurredAt: T('11:05:00'),
  })
  processStoredEvents(db, 50, T('11:06:00'))
  await deliver({
    eventId: 'evt-old', recordType: 'contact', recordId: 'SF-1',
    fields: { phone: '333' }, changedBy: 'sales@vendor.com', occurredAt: T('11:00:00'),
  })
  processStoredEvents(db, 50, T('11:07:00'))

  check('the newer value stands', getValue(db, 'contact', 1, 'phone'), '444')
  const old = db.prepare("SELECT * FROM inbound_events WHERE event_id='evt-old'").get()
  check('the older one is ignored', old.status, 'ignored')
  check('but it is kept as evidence, not deleted', typeof old.raw_body, 'string')
  const losers = db.prepare(
    "SELECT count(*) AS c FROM field_history WHERE outcome='superseded' AND new_value='333'",
  ).get()
  check('and the losing value is on record with its author', losers.c, 1)

  // ------------------------------------------------------------------
  head(4, 'A change from Salesforce is never sent back')
  // ------------------------------------------------------------------
  savePortalEdit(db, 'contact', 1, { city: 'Mumbai' }, 'finance@client', T('12:00:00'))
  await worker().tick(T('12:00:01'))
  check('the queue drains', db.prepare('SELECT count(*) AS c FROM outbound_queue').get().c, 0)

  const echo = JSON.parse(fake.webhooks().at(-1)!.body)
  await deliver({ ...echo, eventId: 'evt-echo' })
  processStoredEvents(db, 50, T('12:00:30'))
  check('our own echo queues nothing back',
    db.prepare('SELECT count(*) AS c FROM outbound_queue').get().c, 0)
  check('the value is unchanged', getValue(db, 'contact', 1, 'city'), 'Mumbai')
  check('and the author is still the finance user, not the integration',
    getFieldState(db, 'contact', 1, 'city')!.changed_by, 'finance@client')
  console.log('   There is no step 5. The loop cannot start, by construction.')

  // ------------------------------------------------------------------
  head(5, 'A late echo cannot revert a newer edit')
  // ------------------------------------------------------------------
  savePortalEdit(db, 'contact', 1, { city: 'Pune' }, 'finance@client', T('13:00:00'))
  await worker().tick(T('13:00:05'))
  savePortalEdit(db, 'contact', 1, { city: 'Agra' }, 'finance@client', T('13:00:06'))
  await worker().tick(T('13:00:07'))
  check('we remember we sent Pune', wasSentByUs(db, 'contact', 1, 'city', 'Pune'), true)

  // Salesforce only applied our Pune write at 13:00:08, so its echo is stamped
  // LATER than the Agra save it would otherwise revert.
  const outcome = applyIncomingField(db, {
    recordType: 'contact', recordId: 1, fieldName: 'city', value: 'Pune',
    changedBy: 'integration', occurredAt: T('13:00:08'), approximate: false,
  })
  check('the late echo is recognised', outcome, 'late-echo')
  check('Agra survives', getValue(db, 'contact', 1, 'city'), 'Agra')

  // ------------------------------------------------------------------
  head(6, 'The rate cap is enforced, retries included')
  // ------------------------------------------------------------------
  for (let i = 100; i < 400; i++) {
    db.prepare('INSERT INTO contacts (id, created_at, updated_at) VALUES (?,?,?)').run(i, 'T0', 'T0')
    savePortalEdit(db, 'contact', i, { city: 'Bulk' }, 'finance@client', T('14:00:00'))
  }
  const w = worker()
  while (db.prepare("SELECT count(*) AS c FROM outbound_queue WHERE status='pending'").get().c > 0) {
    await w.tick(T('14:00:01'))
  }
  check('300 records sent, zero refused for rate', fake.rejectedCount(), 0)
  console.log(`   ${fake.callCount()} calls made, capped at 100/sec, self-limited to 80/sec.`)

  // ------------------------------------------------------------------
  head(7, 'A 6-hour outage, and a restart in the middle of it')
  // ------------------------------------------------------------------
  console.log('   02:00  Salesforce goes down. Finance keeps working.')
  fake.setDown(true)
  savePortalEdit(db, 'contact', 1, { owner_email: 'asha@client' }, 'finance@client', T('02:00:00'))
  await worker().tick(T('02:00:01'))
  check('the change is owed, on disk',
    db.prepare("SELECT status FROM outbound_queue WHERE record_id=1").get().status, 'pending')

  console.log('   04:00  sales edits the city in Salesforce. That webhook never reaches us.')
  fake.edit('contact', 'SF-1', { city: 'Surat' }, 'sales@vendor.com', T('04:00:00'))
  check('we still hold the old value', getValue(db, 'contact', 1, 'city'), 'Agra')

  console.log('   05:00  our process restarts. Every bit of in-memory state is lost.')
  db.close()
  db = openDb(file)                                   // fresh handle, fresh Worker
  check('the queued change is still there',
    db.prepare("SELECT status FROM outbound_queue WHERE record_id=1").get().status, 'pending')

  console.log('   08:00  Salesforce comes back.')
  fake.setDown(false)
  const w2 = new Worker(db, makeHttpSender(fake.url), limiter)
  while (db.prepare("SELECT count(*) AS c FROM outbound_queue WHERE status='pending'").get().c > 0) {
    await w2.tick(T('08:00:00'))
  }
  check('the outbound backlog drains', fake.records().get('SF-1')!.owner_email, 'asha@client')

  console.log('   08:15  the ordinary sweep runs. No outage mode, no trigger.')
  await runSweep(db, makeChangedSince(fake.url), T('08:15:00'), limiter)
  check('the lost Salesforce change is recovered', getValue(db, 'contact', 1, 'city'), 'Surat')
  // The row that actually recovered the city. Other sweep rows in the same pass
  // are superseded ones, and those carry their own reason instead.
  const rec = db.prepare(
    `SELECT * FROM field_history
       WHERE source='reconciliation' AND field_name='city' AND outcome='applied'
       ORDER BY id DESC LIMIT 1`,
  ).get()
  check('and it says what it could not recover',
    /intermediate history unavailable/.test(rec.note), true)

  // ------------------------------------------------------------------
  head(8, 'The numbers we would watch (spec section 11)')
  // ------------------------------------------------------------------
  const oldest = db.prepare(
    "SELECT min(queued_at) AS t FROM outbound_queue WHERE status='pending'",
  ).get().t
  const unprocessed = db.prepare(
    "SELECT count(*) AS c FROM inbound_events WHERE status='stored'",
  ).get().c
  const parked = db.prepare(
    "SELECT count(*) AS c FROM outbound_queue WHERE status='needs_attention'",
  ).get().c
  console.log(`   paged:   oldest pending queue row      ${oldest ?? 'none'}`)
  console.log(`   paged:   events stored, not processed  ${unprocessed}`)
  console.log(`   paged:   rows in needs_attention       ${parked}`)
  console.log(`   watched: failed signature checks       ${badSignatureCount()}`)
  console.log(`   watched: near-miss stale rejections    ${nearMissStaleCount(db)}  (clock drift)`)
  console.log(`   watched: API calls used                ${limiter.used()}`)

  console.log('\n   In production the sweep runs every 15 minutes on a timer and finishes')
  console.log('   in about 5. The demo calls it by hand: a timer would only make this')
  console.log('   slower to read, and the sweep keeps no memory between runs.')

  // ------------------------------------------------------------------
  console.log(`\n${'='.repeat(70)}`)
  limiter.stop()
  await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) })
  await fake.stop()
  db.close()
  try { unlinkSync(file) } catch { /* already gone */ }

  if (failures > 0) {
    console.log(`${failures} CHECK(S) FAILED`)
    process.exit(1)
  }
  console.log('All checks passed.')
}

main().catch((e) => { console.error(e); process.exit(1) })
