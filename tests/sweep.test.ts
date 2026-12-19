import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.ts'
import { getValue, getFieldState } from '../src/state.ts'
import { savePortalEdit } from '../src/portal.ts'
import { applyIncomingField } from '../src/inbound.ts'
import { RateLimiter } from '../src/ratelimit.ts'
import { runSweep, makeChangedSince, type ChangedSince } from '../src/sweep.ts'
import { Worker, makeHttpSender } from '../src/outbound.ts'
import { startFakeSalesforce } from '../src/fake-salesforce.ts'
import {
  makeContact, allHistory, lastHistory, historyCount, eventCount, contactCount,
} from './helpers.ts'

const T = (s: string) => `2026-12-19T${s}.000Z`
const limiter = () => new RateLimiter(100000)

/** A ChangedSince stub that replays fixed pages. */
function fetchChanged(pages: any[][]): ChangedSince {
  return async (_since, cursor) => {
    const i = Number(cursor ?? 0)
    return { records: pages[i] ?? [], cursor: i + 1 < pages.length ? String(i + 1) : undefined }
  }
}

/** A ChangedSince stub returning one contact with these fields. */
function fetchReturning(fields: Record<string, string>, at = T('10:00:00')): ChangedSince {
  return fetchChanged([[{
    type: 'contact', id: 'SF-1', fields, changedAt: at, changedBy: 'sales@vendor.com',
  }]])
}

function fresh(city = 'Noida', at = T('09:00:00')) {
  const db = openDb(':memory:')
  makeContact(db, 1, null, 'SF-1')
  applyIncomingField(db, {
    recordType: 'contact', recordId: 1, fieldName: 'city', value: city,
    changedBy: 'sales@vendor.com', occurredAt: at, approximate: false,
  })
  return db
}

// ---- the outage, end to end ---------------------------------------------

test('changes made during a 6-hour outage are recovered by the next sweep', async () => {
  const fake = await startFakeSalesforce({})
  const db = openDb(':memory:')
  makeContact(db, 1)
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('02:00:00'))
  const l = limiter()
  await new Worker(db, makeHttpSender(fake.url), l).tick(T('02:00:01'))
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Noida')

  fake.setDown(true)                                  // the 6-hour outage
  fake.edit('contact', 'SF-1', { city: 'Pune' }, 'sales@vendor.com', T('05:00:00'))
  fake.setDown(false)                                 // the webhook never arrived

  await runSweep(db, makeChangedSince(fake.url), T('09:00:00'), l)
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Pune')
  l.stop(); await fake.stop()
})

test('recovery restores the current value but NOT the lost history', async () => {
  const db = fresh('111')                               // phone-like story on city
  const l = limiter()
  // 111 -> 222 -> 333 happened during the outage; the sweep sees only 333
  await runSweep(db, fetchReturning({ city: '333' }, T('05:00:00')), T('09:00:00'), l)
  assert.equal(getValue(db, 'contact', 1, 'city'), '333')
  const h = allHistory(db, 'contact', 1, 'city')
  assert.equal(h.at(-1)!.source, 'reconciliation')
  assert.match(h.at(-1)!.note, /intermediate history unavailable/)
  // This is a stated limitation (A-3b), not a bug. The test exists so that it
  // stays stated instead of quietly becoming a surprise.
  l.stop()
})

test('there is no outage mode: an ordinary sweep does the repair', async () => {
  const db = fresh()
  const l = limiter()
  // no flag, no trigger, no detection -- the same call either way
  assert.equal(await runSweep(db, fetchReturning({ city: 'Pune' }), T('11:00:00'), l), 1)
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Pune')
  l.stop()
})

test('sweep rows never reach inbound_events', async () => {
  const db = fresh()
  const l = limiter()
  const before = eventCount(db)
  await runSweep(db, fetchReturning({ city: 'Pune' }), T('11:00:00'), l)
  assert.equal(eventCount(db), before)
  // spec §10: 432,000 raw bodies per sweep that we would never replay
  l.stop()
})

test('running the same sweep twice changes nothing the second time', async () => {
  const db = fresh()
  const l = limiter()
  const before = historyCount(db)
  await runSweep(db, fetchReturning({ city: 'Pune' }), T('11:00:00'), l)
  await runSweep(db, fetchReturning({ city: 'Pune' }), T('11:15:00'), l)
  assert.equal(historyCount(db), before + 1)     // not + 2
  // the 24h window overlaps by design. The identical-value rule absorbs it.
  l.stop()
})

// ---- Review Focus #3 -----------------------------------------------------

test('the sweep never overrides a field that is locked by a queue row', async () => {
  const db = openDb(':memory:')
  makeContact(db, 1, null, 'SF-1')
  savePortalEdit(db, 'contact', 1, { city: 'Noida' }, 'f@c', T('10:00:00'))   // locks city
  const l = limiter()
  await runSweep(db, fetchReturning({ city: 'Pune' }, T('10:00:30')), T('10:01:00'), l)
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Noida')
  assert.equal(lastHistory(db).outcome, 'superseded')
  l.stop()
})

test('an approximate value is replaced outright by the next precise webhook', async () => {
  const db = fresh()
  const l = limiter()
  await runSweep(db, fetchReturning({ city: 'Pune' }, T('11:00:00')), T('11:30:00'), l)
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.time_is_approximate, 1)

  // an OLDER precise webhook still wins: a fact beats a guess
  applyIncomingField(db, {
    recordType: 'contact', recordId: 1, fieldName: 'city', value: 'Agra',
    changedBy: 'sales@vendor.com', occurredAt: T('10:00:00'), approximate: false,
  })
  assert.equal(getValue(db, 'contact', 1, 'city'), 'Agra')
  assert.equal(getFieldState(db, 'contact', 1, 'city')!.time_is_approximate, 0)
  l.stop()
})

test('a sweep row for a record we have never seen is resolved, not duplicated', async () => {
  const db = openDb(':memory:')
  makeContact(db, 1, null, 'SF-1')
  const l = limiter()
  await runSweep(db, fetchChanged([[
    { type: 'contact', id: 'SF-1', fields: { city: 'A' }, changedAt: T('10:00:00'), changedBy: 's' },
    { type: 'contact', id: 'SF-2', fields: { city: 'B' }, changedAt: T('10:00:00'), changedBy: 's' },
  ]]), T('11:00:00'), l)
  assert.equal(contactCount(db), 2)      // SF-1 matched, SF-2 created. Not three.
  l.stop()
})

test('the sweep takes its reads from the same budget as the worker', async () => {
  const db = fresh()
  const l = new RateLimiter(80)
  await runSweep(db, fetchChanged([[], [], []]), T('11:00:00'), l)
  assert.equal(l.used(), 3)       // one token per page, same limiter the worker uses
  l.stop()
})

test('the window is fixed: it asks for changes since now minus windowHours', async () => {
  const db = fresh()
  const l = limiter()
  let askedFor = ''
  await runSweep(db, async (since) => { askedFor = since; return { records: [] } },
    T('11:00:00'), l, 24)
  assert.equal(askedFor, '2026-12-18T11:00:00.000Z')
  // fixed, not a watermark: no marker to skip past an unfilled gap
  l.stop()
})

test('the sweep pages until the cursor runs out', async () => {
  const db = fresh()
  const l = limiter()
  const row = (id: string) => ({
    type: 'contact' as const, id, fields: { city: id }, changedAt: T('10:00:00'), changedBy: 's',
  })
  const handled = await runSweep(db, fetchChanged([[row('SF-1')], [row('SF-2')], [row('SF-3')]]),
    T('11:00:00'), l)
  assert.equal(handled, 3)
  l.stop()
})
