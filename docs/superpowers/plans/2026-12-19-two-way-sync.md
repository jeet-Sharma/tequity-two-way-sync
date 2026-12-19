# Two-Way Sync — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a small, runnable demo that proves the four rules the brief grades: no lost changes, no loops, correct conflict resolution per field, and recovery after an outage.

**Architecture:** One SQLite file is the boundary. Changes coming in from Salesforce go through one rule (`inbound.ts`) that never writes to the outbound queue — that is what stops the loop. Changes going out sit in a durable queue table and are sent by a worker that re-reads the row version before it believes any response. A fake Salesforce, written by us, runs as a real HTTP server so the rate cap and the failures are real.

**Tech Stack:** TypeScript on Node.js 24+, run directly with no build step. `node:sqlite`, `node:http`, `node:test`, `node:crypto`. **No npm dependencies at all.**

**Spec:** [docs/superpowers/specs/2026-12-19-two-way-sync-design.md](../specs/2026-12-19-two-way-sync-design.md) (revision 5)

**Requirements:** [docs/01-requirements.md](../../01-requirements.md)

## Global Constraints

- **Node.js 24.0.0 or newer.** Put `"engines": { "node": ">=24.0.0" }` in `package.json`. Reason in Appendix A of the spec: `node:sqlite` needs 22.5 and running `.ts` with no build step needs 23.6.
- **No dependencies.** `package.json` has no `dependencies` and no `devDependencies`. `npm install` must install nothing.
- **Two commands at most:** `npm install` then `node demo.ts`. Tests run with `node --test tests/`.
- **The nine fields, and no others.** Customer: `name`, `status`, `owner_email`. Contact: `full_name`, `phone`, `email`, `city`, `owner_email`, `customer_id`.
- **Times are ISO-8601 strings** (`2026-12-19T10:00:00.000Z`) compared as text. They sort correctly, so `<` and `>` work. Never use `Date` arithmetic for ordering.
- **Booleans are `0` and `1`.** SQLite has no boolean type.
- **The rate cap counts everything:** updates, creates, retries and sweep reads all pass through the same limiter. The limiter is a **required** argument everywhere it appears — never optional, or a test will quietly bypass the thing it is meant to pin.
- **Never `console.log` inside `src/`.** Only `demo.ts` prints. Modules return values; the demo narrates.
- **Every task ends with a commit.** Do not squash.

## Review Focus

Five things the spec requires that are easy to leave untested. Each one has a test added to the task that owns the code.

1. **A webhook for a record we have never seen, which is really our own create coming back.** The echo of our create can arrive before the create response does. If we match only on `salesforce_id`, we make a second copy of the record. → Task 8.
2. **A contact webhook naming a customer we have never seen.** Must create a stub customer, not throw and not drop the contact. → Task 3.
3. **A whole-record payload touching a field that is locked by a queue row.** The sweep must not use its record-level time to beat a precise field time. → Task 9.
4. **Retries and sweep reads eating the same budget as new writes.** A limiter that only counts first attempts would quietly break the 100/second cap. → Task 6.
5. **A permanent failure on a record that a newer portal edit has since corrected.** It must go back to `pending`, not park for a human over a value nobody is using any more. → Task 7.

---

## File Structure

```
package.json          no dependencies, engines >= 24
README.md             how to run it, what it proves, what it does not
demo.ts               the one command; the only file that prints
src/
  db.ts               open the database, create the six tables
  state.ts            read and write field_state + field_history
  inbound.ts          the one rule for every incoming change (spec §5)
  portal.ts           a portal save, in one transaction (spec §6)
  ratelimit.ts        token bucket shared by worker and sweep
  outbound.ts         the sync worker, and the HTTP sender (spec §6)
  webhook.ts          HTTP front door: check signature, store, ack (spec §5)
  processor.ts        turn stored events into changes
  sweep.ts            reconciliation over a fixed window (spec §10)
  fake-salesforce.ts  our own fake CRM, as a real HTTP server
tests/
  helpers.ts          the small readers and stubs the tests share (Task 1)
  *.test.ts           node:test
```

Each file has one job. `inbound.ts` is the heart of the design and gets the most tests.

**Build order and dependencies:**

```
1 db -> 2 state -> 3 inbound -------> 8 webhook + processor
                \                 \
                 -> 5 portal ------+-> 9 sweep
                              \
     4 fake   6 ratelimit -----+-> 7 worker ------> 10 demo + README
```

Tasks 4 and 6 depend on nothing and can be done at any time. Task 9 depends on 3, 4, 5 and 6 — it needs `savePortalEdit` for its locked-field test.

---

### Task 1: Project setup and the six tables

**Objective:** A database file that opens, creates the six tables, and enforces the two constraints the design leans on hardest.

**Files:**
- Create: `package.json`, `src/db.ts`, `tests/helpers.ts`
- Check first: `.gitignore` already exists — add nothing if it covers `node_modules/` and `*.db`
- Test: `tests/db.test.ts`

**Dependencies:** none.

**Acceptance criteria:**
- `node --test tests/db.test.ts` passes.
- `npm install` reports zero packages added.
- Opening the same file twice returns the rows written the first time.

**Interfaces:**
- Consumes: nothing.
- Produces:
  ```ts
  export type RecordType = 'customer' | 'contact'
  export type Source = 'portal' | 'salesforce' | 'reconciliation'
  export function openDb(path: string): DatabaseSync   // ':memory:' allowed
  ```
  `openDb` creates the tables if they are missing and turns on foreign keys. It is safe to call twice on the same file — that is what makes the restart tests in Tasks 7 and 8 possible.

- [ ] **Step 1: Write the failing test**

```ts
test('openDb creates all six tables', () => {
  const db = openDb(':memory:')
  const names = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map(r => r.name)
  assert.deepEqual(names, ['contacts','customers','field_history','field_state','inbound_events','outbound_queue'])
  // The NOT LIKE matters: AUTOINCREMENT makes SQLite add its own sqlite_sequence
  // table. Without the filter this assertion fails on the very first run.
})

test('reopening an existing file keeps the rows', () => {
  const f = tmpFile()
  const a = openDb(f)
  a.exec("INSERT INTO customers (id, name) VALUES (1, 'Acme')")
  a.close()
  const b = openDb(f)                      // same file, fresh handle
  assert.equal(b.prepare('SELECT name FROM customers WHERE id=1').get().name, 'Acme')
})

test('one record can never have two queue rows', () => {
  const db = openDb(':memory:')
  insertQueueRow(db, 'contact', 1, ['city'], 'pending')
  assert.throws(() => insertQueueRow(db, 'contact', 1, ['phone'], 'needs_attention'), /UNIQUE|PRIMARY/)
})

test('salesforce_id is unique but may be null many times', () => {
  const db = openDb(':memory:')
  db.exec("INSERT INTO customers (id, name) VALUES (1,'a'), (2,'b')")   // both null
  db.exec("UPDATE customers SET salesforce_id='SF-1' WHERE id=1")
  assert.throws(() => db.exec("UPDATE customers SET salesforce_id='SF-1' WHERE id=2"), /UNIQUE/)
})
```

- [ ] **Step 2: Run the test and watch it fail**

Run: `node --test tests/db.test.ts`
Expected: FAIL — `openDb` does not exist.

- [ ] **Step 3: Write `package.json`, `src/db.ts` and `tests/helpers.ts`**

`package.json`: `"type": "module"`, `"engines": { "node": ">=24.0.0" }`, `"scripts": { "start": "node demo.ts", "test": "node --test tests/" }`, no dependencies.

`src/db.ts`: the six tables exactly as spec §4 defines them. The points the tests above pin, plus the columns later tasks need:

- `customers` / `contacts`: `id` (ours), `salesforce_id TEXT UNIQUE` **nullable** on both, the fields, plus `created_at` and `updated_at`. SQLite lets `NULL` repeat under a unique constraint, which is what we want: many records exist before Salesforce knows about them.
- `field_state`: `PRIMARY KEY (record_type, record_id, field_name)`, plus `changed_at`, `changed_by`, `source`, `time_is_approximate`, `last_sent_value`.
- `field_history`: its own `id INTEGER PRIMARY KEY AUTOINCREMENT`, then `record_type, record_id, field_name, old_value, new_value, changed_by, changed_at, source, outcome, caused_by_event_id, note`. `outcome` holds `'applied'` or `'superseded'`. **`note` is required** — Task 9 writes the "intermediate history unavailable" line into it.
- `inbound_events`: `event_id TEXT PRIMARY KEY`, `received_at`, `raw_body`, `status`, plus `attempts`, `next_attempt_at`, `processed_at` and `note`. The last four are what make the retry-with-backoff in Task 8 possible; without them a poison event has nowhere to record that it failed.
- `outbound_queue`: `PRIMARY KEY (record_type, record_id)` — a plain primary key, **not** a partial unique index. Spec §4 says why.
- `contacts.customer_id` references `customers(id)`.
- Index on `field_history (record_type, record_id, field_name)` — every read of history is by field.

`tests/helpers.ts` holds the small readers and stubs every later test file uses, so they are written once:

| Helper | What it is |
|---|---|
| `tmpFile(): string` | a fresh path under `os.tmpdir()` |
| `insertQueueRow(db, type, id, fields: string[], status = 'pending')` | one `INSERT`; used to set up a field lock without going through the portal |
| `queueRow(db, type, id)` / `queueRowCount(db)` | readers |
| `lastHistory(db)` / `allHistory(db, type, id, field)` / `historyCount(db)` | readers |
| `eventRow(db, eventId)` / `eventCount(db)` | readers |
| `getCustomer(db, id)` / `getContact(db, id)` / `contactCount(db)` | readers |
| `post(url, body, sig): Promise<{status, body}>` | a tiny HTTP client for Task 8's tests |
| `fetchChanged(pages)` | a `ChangedSince` stub (Task 9) that replays fixed pages |
| `fetchReturning(fields)` | a `ChangedSince` stub returning one record with those fields |

Each reader is one `SELECT`. `insertQueueRow` is the **only** writer in this file — note it takes a `fields` array, because Task 3 needs it to create a real field lock. Add helpers as later tasks need them; do not let logic grow here.

- [ ] **Step 4: Run the test and watch it pass**

Run: `node --test tests/db.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add package.json src/db.ts tests/helpers.ts tests/db.test.ts
git commit -m "schema: six tables, with the queue key and salesforce_id uniqueness pinned by tests"
```

---

### Task 2: Reading and writing field state and history

**Objective:** One place that writes a field change, so the inbound rule and the portal cannot drift apart.

**Files:**
- Create: `src/state.ts`
- Test: `tests/state.test.ts`

**Dependencies:** Task 1.

**Acceptance criteria:**
- A history row carries both the old value and the new one.
- A losing change leaves a `superseded` history row and changes nothing else.
- `touchChangedAt` moves the clock and leaves the author alone.
- No code path updates or deletes a `field_history` row.

**Interfaces:**
- Consumes: `openDb`, `RecordType`, `Source` from Task 1.
- Produces:
  ```ts
  export type Change = {
    recordType: RecordType
    recordId: number
    fieldName: string
    newValue: string | null
    changedBy: string
    changedAt: string                 // ISO
    source: Source
    timeIsApproximate?: boolean       // default false
    causedByEventId?: string | null
    note?: string | null              // free text; Task 9 uses it
  }
  export type FieldState = {
    changed_at: string; changed_by: string; source: Source
    time_is_approximate: 0 | 1; last_sent_value: string | null
  }
  export function getValue(db, t: RecordType, id: number, field: string): string | null
  export function getFieldState(db, t: RecordType, id: number, field: string): FieldState | undefined
  export function applyChange(db, c: Change): void
  export function recordSuperseded(db, c: Change): void
  export function touchChangedAt(db, t: RecordType, id: number, field: string, at: string): void
  export function setLastSentValue(db, t: RecordType, id: number, field: string, v: string | null): void
  ```
  `applyChange` reads the current value first, then writes four things in one transaction: the value on the record, the record's `updated_at`, the `field_state` row, and a `field_history` row carrying `old_value`, `new_value` and `outcome = 'applied'`.

  `recordSuperseded` writes **only** a history row — `old_value` = what we are keeping, `new_value` = the value that lost, `outcome = 'superseded'` — and changes nothing else.

  `touchChangedAt` moves the clock and leaves `changed_by` and `source` alone. Spec §4: `changed_at` is an ordering clock, not an authorship time.

  **`last_sent_value` is set only by `setLastSentValue`, which only the worker calls.** Nothing on the inbound path may touch it — spec §5 step 3 depends on that.

- [ ] **Step 1: Write the failing test**

```ts
test('applyChange writes the value, the state and an applied history row', () => {
  applyChange(db, { /* city = Noida, portal, finance@client, 10:00 */ })
  assert.equal(getValue(db,'contact',1,'city'), 'Noida')
  assert.equal(getFieldState(db,'contact',1,'city').source, 'portal')
  assert.equal(lastHistory(db).outcome, 'applied')
})

test('a history row carries the old value as well as the new one', () => {
  applyChange(db, {/* city = Noida */}); applyChange(db, {/* city = Pune */})
  assert.equal(lastHistory(db).old_value, 'Noida')
  assert.equal(lastHistory(db).new_value, 'Pune')
  // Without old_value the history cannot answer "what did it used to be",
  // which is the question the brief's audit requirement is really asking.
})

test('recordSuperseded writes history and nothing else', () => {
  applyChange(db, {/* city = Noida, portal, 10:00 */})
  recordSuperseded(db, {/* city = Pune, salesforce, sales@vendor.com, 09:00 */})
  assert.equal(getValue(db,'contact',1,'city'), 'Noida')                   // unchanged
  assert.equal(getFieldState(db,'contact',1,'city').changed_at, '…10:00…') // unchanged
  const h = allHistory(db,'contact',1,'city')
  assert.deepEqual(h.map(r => r.outcome), ['applied','superseded'])
  assert.equal(h[1].new_value, 'Pune')                 // the losing value is kept,
  assert.equal(h[1].changed_by, 'sales@vendor.com')    // with its real author
})

test('touchChangedAt moves the clock but keeps the author', () => {
  applyChange(db, {/* portal, finance@client, 10:00 */})
  touchChangedAt(db,'contact',1,'city','…10:00:08…')
  const s = getFieldState(db,'contact',1,'city')
  assert.equal(s.changed_at, '…10:00:08…')
  assert.equal(s.changed_by, 'finance@client')   // authorship is untouched
  assert.equal(s.source, 'portal')
})

test('applyChange updates the record updated_at', ...)
test('a note survives onto the history row', ...)        // Task 9 depends on this
test('history is never updated or deleted', () => {
  // apply three times; assert three rows survive and row 1 still holds its first value
})
test('an unknown field name is refused', () => {
  assert.throws(() => applyChange(db, { fieldName: 'not_a_field', … }), /unknown field/)
})
```

- [ ] **Step 2: Run the test and watch it fail**

Run: `node --test tests/state.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/state.ts`**

Each exported function is one prepared statement, or for `applyChange` a few inside a transaction. Writing the record value needs the column name interpolated, so **check the field name against the nine allowed names first** and throw on anything else; never build SQL from an unchecked string.

- [ ] **Step 4: Run the test and watch it pass**

Run: `node --test tests/state.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/state.ts tests/state.test.ts
git commit -m "state: per-field value, metadata and append-only history with old values"
```

---

### Task 3: The one inbound rule

This is the heart of the design. Spec §5 is the specification; follow its six steps in order.

**Objective:** One function that decides what happens to every change arriving from Salesforce, whatever its shape, and that never queues anything outbound.

**Files:**
- Create: `src/inbound.ts`
- Test: `tests/inbound.test.ts`

**Dependencies:** Task 2.

**Acceptance criteria:**
- Every one of the six steps in spec §5 has at least one test.
- The tie-break behaves differently for a portal incumbent and a Salesforce incumbent.
- After running every branch, `outbound_queue` is still empty and no `last_sent_value` has changed.

**Interfaces:**
- Consumes: everything from Task 2.
- Produces:
  ```ts
  export type Incoming = {
    recordType: RecordType
    recordId: number
    fieldName: string
    value: string | null
    changedBy: string
    occurredAt: string
    approximate: boolean       // true for whole-record payloads and sweep rows
    eventId?: string | null
  }
  export type Outcome = 'same-value' | 'locked' | 'late-echo' | 'stale' | 'applied'
  export function applyIncomingField(db, incoming: Incoming): Outcome

  // The three-step record lookup from spec §5. Tasks 8 and 9 BOTH need it,
  // so it lives here rather than inside the processor.
  export function resolveRecordId(
    db, t: RecordType, salesforceId: string, ourReference?: string
  ): number
  export function resolveCustomerId(db, salesforceCustomerId: string): number
  ```
  `applyIncomingField` **never writes to `outbound_queue`** — that is the whole loop rule (spec §9) — and **never writes `last_sent_value`**, which is what keeps step 3 honest. It converts its `Incoming` into Task 2's `Change` (`value` → `newValue`, `occurredAt` → `changedAt`, `approximate` → `timeIsApproximate`) and hands it to `applyChange` or `recordSuperseded`.

  `resolveRecordId` is the three-step rule: match `salesforce_id`; if that misses, match our own unique reference (A-6); only then create. `resolveCustomerId` is the narrower case used for a contact's customer link, and creates a stub holding only `salesforce_id`.

- [ ] **Step 1: Write the failing tests — one per step of the rule**

```ts
// step 1 — our own echo
test('same value writes no history row', () => {
  // our city = Noida; incoming city = Noida
  assert.equal(applyIncomingField(db, inc), 'same-value')
  assert.equal(historyCount(db), 1)          // still just the original
})

test('same value advances the clock only when the incoming time is newer AND precise', () => {
  // precise + newer      -> changed_at moves
  // precise + older      -> changed_at does not move
  // approximate + newer  -> changed_at does NOT move
})

test('a frozen clock would let an older event win afterwards', () => {
  // 10:00 portal Noida; 10:00:08 echo Noida (clock -> 10:00:08);
  // then a 10:00:05 salesforce Pune arrives -> must be 'stale'
  // Without step 1 advancing the clock, Pune would win. This is the bug it prevents.
})

// step 2 — locked by a queue row
test('a field named in a queue row refuses every incoming change, whatever the time', () => {
  insertQueueRow(db, 'contact', 1, ['city'], 'pending')
  const out = applyIncomingField(db, {/* city = Pune, far in the future */})
  assert.equal(out, 'locked')
  assert.equal(getValue(db,'contact',1,'city'), 'Noida')     // our value stands
  assert.equal(lastHistory(db).outcome, 'superseded')        // but theirs is on record
})

test('a needs_attention row locks its fields too', () => {
  insertQueueRow(db, 'contact', 1, ['city'], 'needs_attention')
  assert.equal(applyIncomingField(db, {/* city = Pune */}), 'locked')
  // spec §7: unlocking it would let the sweep quietly undo the finance user's
  // change — the exact work the human is there to review.
})

// step 3 — the late echo, after the lock has gone
test('an echo arriving after the queue row is deleted does not revert a newer edit', () => {
  // 10:00    save Noida  -> sent -> last_sent_value = 'Noida', row deleted
  // 10:00:06 save Mumbai -> sent -> last_sent_value = 'Mumbai'
  // 10:00:20 the OLD echo for Noida arrives, stamped with Salesforce's later clock
  assert.equal(applyIncomingField(db, oldEchoNoida), 'late-echo')
  assert.equal(getValue(db,'contact',1,'city'), 'Mumbai')
})

test('nothing on the inbound path ever writes last_sent_value', () => {
  setLastSentValue(db,'contact',1,'city','Noida')
  // run every branch: same-value, locked, late-echo, stale, applied
  assert.equal(getFieldState(db,'contact',1,'city').last_sent_value, 'Noida')
  // If inbound could move it, step 3 would start mistaking real edits for echoes.
})

// step 4 — ordering, precise payloads
test('newer precise beats older', ...)
test('older precise is stale and is kept as superseded history', ...)
test('a precise payload always beats an approximate incumbent, even if older', () => {
  // the guess is provisional by design — spec §5 step 4
  assert.equal(getFieldState(db,'contact',1,'city').time_is_approximate, 0)
})

// step 4 — ordering, whole-record payloads
test('a whole-record payload does not compare times at all', () => {
  // our city = Noida, unlocked, changed_at 11:00
  // the sweep says Pune with a record-level time of 10:00 — older!
  // unlocked means Salesforce accepted Noida, so Pune came after it -> apply
  assert.equal(applyIncomingField(db, {value:'Pune', occurredAt:'…10:00…', approximate:true}), 'applied')
  assert.equal(getFieldState(db,'contact',1,'city').time_is_approximate, 1)
})

// the tie-break — spec §7
test('tie with a portal incumbent: Salesforce wins', ...)
test('tie with a salesforce incumbent: first applied wins', () => {
  // two sales edits both stamped 10:00:00 arriving out of order.
  // Without this, the older would overwrite the newer.
})

// the loop rule — spec §9
test('nothing inbound ever touches outbound_queue', () => {
  // run every branch above, then:
  assert.equal(db.prepare('SELECT count(*) c FROM outbound_queue').get().c, 0)
})

// the record lookup — spec §5
test('resolveRecordId matches on salesforce_id first', ...)
test('resolveRecordId falls back to our own reference', ...)   // Task 8 leans on this
test('resolveRecordId creates only when both lookups miss', ...)

// Review Focus #2
test('a contact naming a customer we have never seen creates a stub', () => {
  const id = resolveCustomerId(db, 'SF-NEW')
  assert.equal(getCustomer(db, id).salesforce_id, 'SF-NEW')
  assert.equal(getCustomer(db, id).name, null)        // filled in later, by the normal rules
  assert.equal(resolveCustomerId(db, 'SF-NEW'), id)   // called twice, same row
})
```

- [ ] **Step 2: Run the tests and watch them fail**

Run: `node --test tests/inbound.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/inbound.ts`**

Follow spec §5's six steps in that order and return as soon as one matches. The order is load-bearing: step 1 before step 2 means our own echo never writes a `superseded` row; step 2 before step 3 means a field still in flight is refused before `last_sent_value` is even looked at.

The one piece of logic the signature and the tests do not determine is step 4, so here it is as the spec states it:

```
if incoming.approximate:
    # No time comparison at all. Reaching step 4 means the field is unlocked,
    # which means Salesforce accepted our value. It now differs, so it changed
    # after us. Apply it, with time_is_approximate = 1.
    APPLY
else:
    if state.time_is_approximate:                 APPLY   # a fact beats a guess
    elif incoming.occurredAt >  state.changed_at: APPLY
    elif incoming.occurredAt <  state.changed_at: return 'stale'  (+ superseded history)
    else:                                         tie-break on state.source   # §7
```

A field is locked when a queue row names it and its status is `pending` **or** `needs_attention`.

- [ ] **Step 4: Run the tests and watch them pass**

Run: `node --test tests/inbound.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/inbound.ts tests/inbound.test.ts
git commit -m "inbound: one rule for every incoming change, with the loop rule under test"
```

---

### Task 4: The fake Salesforce

**Objective:** A CRM we control, which enforces a real rate cap, can go down, and rounds its timestamps the way a real one might.

**Files:**
- Create: `src/fake-salesforce.ts`
- Test: `tests/fake-salesforce.test.ts`

**Dependencies:** none. It must not import any of our other modules, and must stay that way — a fake that shares our code cannot disagree with us.

**Acceptance criteria:**
- The 101st call in one second is refused, and `rejectedCount()` sees it.
- A repeated create returns the existing id rather than making a second record.
- `changed-since` returns whole records with one time each, and no per-field times.

**Interfaces:**
- Produces:
  ```ts
  export type FakeOptions = {
    maxPerSecond?: number          // default 100, the brief's hard cap
    webhookUrl?: string            // where it posts changes; omit for none
    secret?: string                // signs the webhooks it posts
  }
  export type Fake = {
    url: string
    stop(): Promise<void>
    setDown(down: boolean): void                 // simulates the 6-hour outage
    failNext(kind: 'temporary' | 'permanent', times: number): void
    edit(t, sfId, fields, by, at): void          // a sales user edits in Salesforce
    records(): Map<string, Record<string, string>>   // keyed by salesforce id
    callCount(): number                          // every request it received
    rejectedCount(): number                      // how many of those got a 429
    webhooks(): Array<{ eventId, body, signature }>  // everything it posted out
  }
  export function startFakeSalesforce(o: FakeOptions): Promise<Fake>
  ```

**Ids:** the fake mints `SF-1`, `SF-2`, … in creation order, and `records()` is keyed by that id. Tests depend on this being predictable, so it is part of the contract, not an implementation detail.

HTTP surface, kept as small as it can be:
- `POST /records/:type` — create. The body carries `reference` (our id). Returns `201 { id }`. If that reference already exists, returns **`409 { id }` with the existing id** — the case spec §6 says we must treat as success.
- `PATCH /records/:type/:id` — update the named fields. `200`.
- `GET /changed-since?since=…&cursor=…` — up to 200 whole records, each with one record-level time. This is assumption A-3, and the fake is the only place it exists.
- Over the cap: `429`. Down: connection refused. `failNext('permanent')`: `422`.

- [ ] **Step 1: Write the failing test**

```ts
test('ids are minted SF-1, SF-2 in order and records() is keyed by them', ...)

test('a create returns an id, and the same reference again returns 409 with that id', ...)

test('over the cap it answers 429, and both counters see it', () => {
  // 101 calls inside one second
  assert.equal(fake.rejectedCount(), 1)
  assert.equal(fake.callCount(), 101)     // the cap counts every call, not just the good ones
})

test('setDown(true) makes every call fail, setDown(false) restores it', ...)

test('an edit posts a signed webhook, and webhooks() captures it', () => {
  fake.edit('contact','SF-1',{city:'Pune'},'sales@vendor','…10:00…')
  const w = fake.webhooks().at(-1)
  assert.ok(verifyWith(secret, w.body, w.signature))
})

test('changed-since returns whole records with one record-level time, 200 at a time', () => {
  const page = await getChangedSince(fake.url, since)
  // This is A-3b: no per-field times. The fake must NOT offer them, or our sweep
  // would be tested against a capability we have not been promised.
  assert.equal('fieldTimes' in page.records[0], false)
  assert.ok(page.records[0].changedAt)
})

test('the webhooks it posts have second-rounded times', () => {
  assert.match(JSON.parse(fake.webhooks().at(-1).body).occurredAt, /:\d\d\.000Z$/)
})
```

- [ ] **Step 2: Run it and watch it fail**

Run: `node --test tests/fake-salesforce.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/fake-salesforce.ts`**

`node:http` only. Hold records in a `Map`. The rate cap is a count of requests in the current second, reset on the second — it is the brief's hard limit, so it counts **every** request, including ones that go on to fail. Sign webhooks with `crypto.createHmac('sha256', secret)` over the raw body.

Give it a deliberately imperfect clock: round `occurredAt` **down to the whole second** on the webhooks it posts. The spec's tie-break exists because Salesforce may do exactly this, and a fake with millisecond precision would never produce the tie we need to test.

- [ ] **Step 4: Run it and watch it pass**

Run: `node --test tests/fake-salesforce.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/fake-salesforce.ts tests/fake-salesforce.test.ts
git commit -m "fake salesforce: real http, real rate cap, second-rounded timestamps"
```

---

### Task 5: A portal save

**Objective:** A finance user's save writes history and takes on a durable sync obligation, together or not at all.

**Files:**
- Create: `src/portal.ts`
- Test: `tests/portal.test.ts`

**Dependencies:** Task 2.

**Acceptance criteria:**
- Two saves on one record leave exactly one queue row, with the version bumped.
- The queue row holds no value.
- A save that throws partway leaves no trace.

**Interfaces:**
- Consumes: `applyChange` from Task 2.
- Produces:
  ```ts
  export function savePortalEdit(
    db, t: RecordType, id: number,
    fields: Record<string, string | null>,
    actorEmail: string, now: string,
    claimedEditor?: string            // what the request body said; logged, not trusted
  ): void
  ```
  One transaction, following spec §6: write each field's value, state and history with `source = 'portal'`, then upsert one `outbound_queue` row — merging the field names into `fields_pending` and **bumping `version`**.

  The time is `now` (the caller passes the database clock); the actor is `actorEmail` (the caller passes the session user). `claimedEditor` is the sample payload's `editedBy`: it goes into the history row's `note` so it is on record, and **it is never used as the author** — assumption A-5.

- [ ] **Step 1: Write the failing test**

```ts
test('a three-field save makes one queue row with three fields and version 1', ...)

test('a second save merges into the same row and bumps the version', () => {
  savePortalEdit(db,'contact',1,{city:'Noida'},'finance@client','…10:00…')
  savePortalEdit(db,'contact',1,{phone:'222'},'finance@client','…10:01…')
  const row = queueRow(db,'contact',1)
  assert.deepEqual(JSON.parse(row.fields_pending).sort(), ['city','phone'])
  assert.equal(row.version, 2)
  assert.equal(queueRowCount(db), 1)          // never two rows for one record
})

test('a save on a needs_attention row puts it back to pending', () => {
  // the user may well have corrected whatever Salesforce refused
})

test('the queue row stores no value', () => {
  assert.equal('value' in queueRow(db,'contact',1), false)
  // the worker reads the current value at send time; a snapshot could be stale
})

test('editedBy from the body is recorded but never becomes the author', () => {
  savePortalEdit(db,'contact',1,{city:'Noida'},'finance@client','…10:00…','someone.else@x')
  assert.equal(lastHistory(db).changed_by, 'finance@client')
  assert.match(lastHistory(db).note, /someone\.else@x/)
})

test('history is written even though the queue row holds no value', ...)

test('a failure partway through writes nothing at all', () => {
  assert.throws(() => savePortalEdit(db,'contact',1,{city:'Noida', not_a_field:'x'}, …))
  assert.equal(queueRowCount(db), 0)
  assert.equal(historyCount(db), 0)
})
```

- [ ] **Step 2: Run it and watch it fail**

Run: `node --test tests/portal.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/portal.ts`** — one `BEGIN`/`COMMIT` around the whole thing.

- [ ] **Step 4: Run it and watch it pass**

Run: `node --test tests/portal.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/portal.ts tests/portal.test.ts
git commit -m "portal: save and queue in one transaction, version bumped on every edit"
```

---

### Task 6: The rate limiter

**Objective:** One budget that everything we send comes out of, so the brief's cap cannot be broken by accident.

**Files:**
- Create: `src/ratelimit.ts`
- Test: `tests/ratelimit.test.ts`

**Dependencies:** none.

**Acceptance criteria:** more than N calls in a second is impossible, and retries and sweep reads are counted.

**Interfaces:**
- Produces:
  ```ts
  export class RateLimiter {
    constructor(perSecond: number)
    take(): Promise<void>       // resolves when a token is free
    used(): number              // total tokens taken, for tests and the demo
  }
  ```
  One limiter instance is shared by the worker **and** the sweep, and both take it as a required argument. That shared instance is how the spec's 80/second budget is actually enforced — see Review Focus #4.

- [ ] **Step 1: Write the failing test**

```ts
test('it never lets more than N through in a second', async () => {
  const l = new RateLimiter(10)
  const t0 = Date.now()
  for (let i = 0; i < 15; i++) await l.take()
  assert.ok(Date.now() - t0 >= 400)      // 15 at 10/sec cannot finish instantly
})

test('retries and sweep reads come out of the same budget', async () => {
  // one limiter, shared. Take 5 as "writes", 5 as "retries", 5 as "sweep".
  assert.equal(l.used(), 15)
  // If retries were free, the brief's 100/sec cap would be broken silently.
})
```

- [ ] **Step 2: Run it and watch it fail**

Run: `node --test tests/ratelimit.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/ratelimit.ts`** — a token bucket refilled on a timer, or a queue of waiters released on an interval. Around 25 lines. There is no dependency budget, so do not reach for a library.

- [ ] **Step 4: Run it and watch it pass**

Run: `node --test tests/ratelimit.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ratelimit.ts tests/ratelimit.test.ts
git commit -m "ratelimit: one shared budget for writes, retries and sweep reads"
```

---

### Task 7: The sync worker

Spec §6. This task owns three of the five regression tests the exercise asks for — concurrent edits, delayed echoes and restart recovery. Duplicate and older events belong to Task 8.

**Objective:** Send what we owe Salesforce, never lose a change, and never believe a response that arrived after the record moved on.

**Files:**
- Create: `src/outbound.ts`
- Test: `tests/outbound.test.ts`

**Dependencies:** Tasks 2, 4, 5, 6.

**Acceptance criteria:**
- A save landing mid-flight is never marked as sent.
- A create retried after a timeout leaves exactly one record in the fake.
- A pending call survives the database handle being closed and reopened.
- Running against the fake at its cap produces zero `429`s, and a `429` that does happen is retried rather than dropped.

**Interfaces:**
- Consumes: `state.ts`, `ratelimit.ts`, and the `Fake` from Task 4 in tests.
- Produces:
  ```ts
  export type SendRequest =
    | { op: 'create', recordType: RecordType, reference: string, fields: Record<string,string|null> }
    | { op: 'update', recordType: RecordType, salesforceId: string, fields: Record<string,string|null> }
  export type SendResult =
    | { kind: 'success', salesforceId?: string }
    | { kind: 'already-exists', salesforceId: string }
    | { kind: 'temporary' }
    | { kind: 'permanent', reason: string }
  export type Sender = (r: SendRequest) => Promise<SendResult>

  // The real sender, used by the demo and by the end-to-end tests.
  export function makeHttpSender(baseUrl: string): Sender

  export class Worker {
    constructor(db, send: Sender, limiter: RateLimiter)
    tick(now: string): Promise<number>     // returns how many rows it handled
  }
  ```
  `makeHttpSender` is the only place HTTP results become `SendResult` kinds, so the classification lives in one testable function:

  | From Salesforce | Becomes | Why |
  |---|---|---|
  | `2xx` | `success` (with `id` on a create) | — |
  | `409` | `already-exists` | spec §6: the expected answer when a create landed but its response was lost |
  | `429`, `5xx`, connection refused, timeout | `temporary` | spec §6: *"If Salesforce tells us to slow down, we slow down and keep the work"* |
  | other `4xx` | `permanent` with the body as the reason | the request itself was refused |

  A `Worker` holds **no state between ticks**. Everything it needs is in the database. That is what makes the restart test below meaningful.

The loop, from spec §6:

```
claim:  SELECT … WHERE status='pending' AND next_attempt_at <= now
        ORDER BY queued_at LIMIT n FOR UPDATE SKIP LOCKED
        (SQLite has no SKIP LOCKED. Use a claim column — set claimed_by and
         claimed_at in one UPDATE … WHERE status='pending' — and leave a
         comment naming the production form. See "Known differences".)
note the version at claim time
read the CURRENT value of each field in fields_pending
translate relationships: customer_id goes out as the CUSTOMER'S salesforce_id,
         never as our own id (spec §6)

no salesforce_id            -> create, sending our id as `reference`
contact whose customer has
  no salesforce_id yet      -> leave pending, try next tick
otherwise                   -> one update carrying all the fields

ONE GATE, before any response is looked at:
    re-read the version. Changed? Clear nothing, stay pending, ignore the
    response whatever it said. The only exception is salesforce_id from a
    create — write it anyway, because losing it strands the record forever.

past the gate, ALL IN ONE TRANSACTION per outcome:
  success        -> was it a create? write salesforce_id
                    remove the sent fields, set last_sent_value on each,
                    delete the row if the list is now empty
  already-exists -> treat as success, take the id, then as above
  temporary      -> attempts++, backoff, stay pending
  timeout        -> treat as temporary
  permanent      -> status 'needs_attention' + the reason
```

- [ ] **Step 1: Write the failing tests**

```ts
// --- the version gate (REGRESSION: concurrent edits) ---
test('a save landing mid-flight is not marked as sent', async () => {
  savePortalEdit(db,'contact',1,{city:'Noida'},'f@c','…10:00…')        // version 1
  const send = async () => {                                            // in-flight
    savePortalEdit(db,'contact',1,{city:'Mumbai'},'f@c','…10:00:02…')   // version 2
    return { kind: 'success' }
  }
  await new Worker(db, send, l).tick('…10:00:01…')
  assert.ok(queueRow(db,'contact',1))                                   // still pending
  assert.deepEqual(JSON.parse(queueRow(db,'contact',1).fields_pending), ['city'])
  // and the NEXT tick sends Mumbai, the current value, not the stale Noida
})

test('a create whose version moved still writes salesforce_id', () => {
  // the one write allowed through the gate. Without it the record is stranded
  // and every contact pointing at it is stuck forever.
})

// Review Focus #5
test('a permanent error on a record a newer edit has corrected goes back to pending', () => {
  assert.equal(queueRow(db,'contact',1).status, 'pending')
})

// --- one transaction per outcome ---
test('a crash between writing salesforce_id and clearing the queue leaves neither half', () => {
  // make the queue update throw; assert salesforce_id did not land either.
  // spec §6: a record that exists in Salesforce with no id on our side is
  // permanently stuck, so the two writes must be one transaction.
})

// --- classification (makeHttpSender) ---
test('429 becomes temporary and the work is kept', async () => {
  // spec §6 / FR-13: we slow down, we do not drop
  assert.equal(await sender(req), { kind: 'temporary' })
  assert.ok(queueRow(db,'contact',1))
})
test('409 becomes already-exists, 422 becomes permanent, 500 becomes temporary', ...)

// --- creates and relationships ---
test('"already exists" is a success, not a failure', async () => {
  assert.equal(getContact(db,1).salesforce_id, 'SF-77')
  assert.equal(queueRowCount(db), 0)
})

test('a timeout followed by a retry creates exactly one record', async () => {
  // A-6: our id as the unique reference is what makes this safe
  assert.equal(fake.records().size, 1)
})

test('a contact waits for its customer to get a salesforce_id', ...)

test('customer_id is sent as the customer\'s salesforce_id, never ours', async () => {
  // our customer id 7 is Salesforce's SF-3
  assert.equal(fake.records().get('SF-9').customer_id, 'SF-3')
  // sending our own 7 would point the contact at a record Salesforce does not have
})

// --- REGRESSION: delayed echo ---
test('the full echo story, end to end', async () => {
  // 10:00    save city = Noida ....... queued, city locked
  // 10:00:05 worker sends it ......... row deleted, last_sent_value = 'Noida'
  // 10:00:06 save city = Mumbai ...... queued again
  // 10:00:20 the OLD Noida echo arrives — must NOT revert Mumbai
  assert.equal(getValue(db,'contact',1,'city'), 'Mumbai')
})

// --- REGRESSION: restart recovery (outbound) ---
test('a pending call survives losing every bit of in-memory state', async () => {
  const f = tmpFile()
  let db = openDb(f)
  savePortalEdit(db,'contact',1,{city:'Noida'},'f@c','…10:00…')
  fake.setDown(true)
  await new Worker(db, makeHttpSender(fake.url), l).tick('…10:00:01…')   // fails, stays pending
  db.close()                                            // everything in memory is gone

  db = openDb(f)                                        // fresh handle, fresh Worker
  fake.setDown(false)
  await new Worker(db, makeHttpSender(fake.url), l).tick('…10:05…')
  assert.equal(queueRowCount(db), 0)                    // it went, after the restart
  assert.equal(fake.records().get('SF-1').city, 'Noida')
})

// --- rate limiting ---
test('the worker never exceeds the cap the fake enforces', async () => {
  // 300 queued records, fake capped at 100/sec, worker limited to 80
  assert.equal(fake.rejectedCount(), 0)
})

// --- the loop rule, from the other side ---
test('a full round trip settles and stops', async () => {
  // portal save -> worker sends -> fake posts the echo -> we process it
  // -> outbound_queue is empty, and stays empty
})
```

- [ ] **Step 2: Run them and watch them fail**

Run: `node --test tests/outbound.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/outbound.ts`**

Write the gate as one `if` at the top of the response handling, before the `switch`. Do not repeat it inside the branches — spec §6 explains that four copies is four chances to forget it. Wrap each outcome's writes in one transaction.

Backoff: `next_attempt_at = now + min(2^attempts, 60) seconds`.

- [ ] **Step 4: Run them and watch them pass**

Run: `node --test tests/outbound.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/outbound.ts tests/outbound.test.ts
git commit -m "worker: one version gate, safe creates, http classification and restart recovery"
```

---

### Task 8: The webhook front door and the processor

**Objective:** Accept a webhook quickly and safely, store it exactly as it arrived, and apply it afterwards without ever applying it twice.

**Files:**
- Create: `src/webhook.ts`, `src/processor.ts`
- Test: `tests/webhook.test.ts`

**Dependencies:** Task 3.

**Acceptance criteria:**
- A bad signature stores nothing; a malformed body is a `400`.
- The same `event_id` twice is applied once, and both calls get `200`.
- The brief's out-of-order story ends with `222`.
- A webhook for our own just-created record does not make a second copy.
- An unprocessed event survives a restart.

**Interfaces:**
- Consumes: `applyIncomingField`, `resolveRecordId`, `resolveCustomerId` from Task 3.
- Produces:
  ```ts
  export function verifySignature(secret: string, rawBody: string, header: string): boolean
  export function startWebhookServer(db, secret: string, port: number): Promise<http.Server>
  export function badSignatureCount(): number                  // spec §11, watched not paged
  export function processStoredEvents(db, limit: number, now: string): number  // how many handled
  export function nearMissStaleCount(db): number               // the clock-drift signal, spec §11
  ```
  The server does four things and no more: check the signature, check the shape, insert into `inbound_events` with the body exactly as received, reply `200`. Nothing is applied on the request thread — spec §5 says why.

- [ ] **Step 1: Write the failing tests**

```ts
test('a bad signature is rejected with 401 and stores nothing', async () => {
  const res = await post(url, body, 'wrong-signature')
  assert.equal(res.status, 401)
  assert.equal(eventCount(db), 0)
  assert.equal(badSignatureCount(), 1)        // a dashboard number, not a pager
})

test('a malformed body is rejected with 400', async () => {
  // signature valid, JSON broken or required fields missing
  assert.equal((await post(url, 'not json', sign('not json'))).status, 400)
  assert.equal(eventCount(db), 0)
})

test('a good one is stored raw and acked, and nothing is applied yet', async () => {
  assert.equal(res.status, 200)
  assert.equal(eventRow(db, 'evt-1').status, 'stored')
  assert.equal(getValue(db,'contact',1,'city'), 'Noida')   // the OLD value, still
})

// --- REGRESSION: duplicate events ---
test('the same event_id twice is stored once and applied once', async () => {
  const r1 = await post(url, body, sig), r2 = await post(url, body, sig)
  assert.equal(eventCount(db), 1)
  assert.equal(historyCount(db), 1)
  assert.equal(r2.status, 200)       // still a 200: Salesforce must not retry forever
})

// --- REGRESSION: older events ---
test("the brief's own out-of-order story", async () => {
  // 10:00 phone = 111 posted, 10:05 phone = 222 posted
  // the 10:05 letter arrives first, then the 10:00 one
  assert.equal(getValue(db,'contact',1,'phone'), '222')
  assert.equal(eventRow(db,'evt-old').status, 'ignored')
  assert.match(eventRow(db,'evt-old').note, /stale/)     // ignored WITH a reason
  assert.ok(eventRow(db,'evt-old').raw_body)             // kept as evidence, not deleted
})

test('an old phone event cannot drag the city backwards', () => {
  // this is what per-field comparison buys us; a record version would fail here
})

test('a near-miss stale rejection is countable', () => {
  // rejected by under 5 seconds -> this is how we watch for clock drift (spec §11)
  assert.equal(nearMissStaleCount(db), 1)
})

// Review Focus #1 — the create race
test('a webhook for an unknown recordId that is really our own create', async () => {
  // we created contact 4417 with reference '4417'; Salesforce made SF-991,
  // and its webhook arrives BEFORE our create response does
  assert.equal(contactCount(db), 1)                  // not two
  assert.equal(getContact(db, 4417).salesforce_id, 'SF-991')
})

test('a webhook for a genuinely new Salesforce record does create one', ...)

test('a history row points back at the webhook that caused it', () => {
  assert.equal(lastHistory(db).caused_by_event_id, 'evt-1')
  // this is what makes "replay the originals through fixed code" possible
})

test('a poison event is retried with growing waits, then marked failed', () => {
  // attempts climbs, next_attempt_at moves out, and it does not block the one behind it
  assert.equal(eventRow(db,'evt-bad').attempts, 3)
  assert.equal(eventRow(db,'evt-bad').status, 'failed')
  assert.equal(getValue(db,'contact',2,'city'), 'Pune')
})

test('applying and marking processed happen together', () => {
  // if the apply throws, the row must still say 'stored', never 'processed'
})

// --- REGRESSION: restart recovery (inbound) ---
test('an unprocessed event survives a restart', async () => {
  const f = tmpFile(); let db = openDb(f)
  await post(url, body, sig)                 // stored, not yet processed
  db.close()                                 // everything in memory is gone
  db = openDb(f)
  assert.equal(processStoredEvents(db, 10, now), 1)
  assert.equal(getValue(db,'contact',1,'city'), 'Pune')
  // spec §10 claims durability in BOTH directions; the outbound half is Task 7's
})
```

- [ ] **Step 2: Run them and watch them fail**

Run: `node --test tests/webhook.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/webhook.ts` and `src/processor.ts`**

Compare signatures with `crypto.timingSafeEqual`, never `===`. Read the body as raw bytes and sign those bytes, not a re-serialised object.

A duplicate `event_id` is caught by the primary key: catch the constraint error and return `200`. A `409` would make Salesforce retry a message we already have.

The processor calls `resolveRecordId` from Task 3 — do not write a second copy of that lookup here. It wraps each event in one transaction with its status update, so an event can never be applied and then forgotten. A failure increments `attempts`, pushes `next_attempt_at` out, and leaves the status `stored`; after three attempts it becomes `failed` with the reason in `note`.

- [ ] **Step 4: Run them and watch them pass**

Run: `node --test tests/webhook.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/webhook.ts src/processor.ts tests/webhook.test.ts
git commit -m "inbound path: signed front door, store-then-ack, duplicate and out-of-order under test"
```

---

### Task 9: The reconciliation sweep

**Objective:** Recover changes whose webhooks never arrived, using one ordinary code path and no outage mode.

**Files:**
- Create: `src/sweep.ts`
- Test: `tests/sweep.test.ts`

**Dependencies:** Tasks 3, 4, 5, 6. (Task 5 is needed by the locked-field test.)

**Acceptance criteria:**
- A change made while the fake was down is recovered by an ordinary sweep.
- Running the same sweep twice writes history once.
- The sweep never overrides a locked field.
- Sweep rows never reach `inbound_events`.
- The lost-history limitation is asserted, not assumed.

**Interfaces:**
- Consumes: `applyIncomingField` and `resolveRecordId` (Task 3), `RateLimiter` (Task 6) — **the same instance the worker uses**.
- Produces:
  ```ts
  export type ChangedSince = (sinceIso: string, cursor?: string) => Promise<{
    records: Array<{ type: RecordType, id: string, fields: Record<string,string>,
                     changedAt: string, changedBy: string }>,
    cursor?: string
  }>
  export function runSweep(db, fetch: ChangedSince, now: string,
                           limiter: RateLimiter, windowHours = 24): Promise<number>
  ```
  The limiter is **required**, not optional — see Global Constraints. Each returned record's Salesforce id goes through `resolveRecordId` to get ours, then every field goes through `applyIncomingField` with `approximate: true`. Sweep rows are **not** written to `inbound_events` — spec §10 explains why.

- [ ] **Step 1: Write the failing tests**

```ts
// --- the outage, end to end ---
test('changes made during a 6-hour outage are recovered by the next sweep', async () => {
  fake.setDown(true)
  fake.edit('contact','SF-1',{city:'Pune'},'sales@vendor','…during…')   // webhook lost
  fake.setDown(false)
  await runSweep(db, fetchChanged(pages), '…after…', l)
  assert.equal(getValue(db,'contact',1,'city'), 'Pune')
})

test('recovery restores the current value but NOT the lost history', async () => {
  // 111 -> 222 -> 333 during the outage; we recover 333 only
  assert.equal(getValue(db,'contact',1,'phone'), '333')
  const h = allHistory(db,'contact',1,'phone')
  assert.equal(h.at(-1).source, 'reconciliation')
  assert.match(h.at(-1).note, /intermediate history unavailable/)
  // This is a stated limitation (A-3b), not a bug. The test exists so that it
  // stays stated instead of quietly becoming a surprise.
})

test('there is no outage mode: an ordinary sweep does the repair', () => {
  // no flag, no trigger, no detection
})

test('sweep rows never reach inbound_events', async () => {
  const before = eventCount(db)
  await runSweep(db, fetchChanged(pages), now, l)
  assert.equal(eventCount(db), before)
  // spec §10: 432,000 raw bodies per sweep that we would never replay
})

test('running the same sweep twice changes nothing the second time', async () => {
  // the 24h window overlaps by design. The identical-value rule absorbs it.
  const before = historyCount(db)
  await runSweep(…); await runSweep(…)
  assert.equal(historyCount(db), before + 1)     // not + 2
})

// Review Focus #3
test('the sweep never overrides a field that is locked by a queue row', async () => {
  savePortalEdit(db,'contact',1,{city:'Noida'},'f@c','…10:00…')   // locks city
  await runSweep(db, fetchReturning({city:'Pune'}), '…10:00:30…', l)
  assert.equal(getValue(db,'contact',1,'city'), 'Noida')
  assert.equal(lastHistory(db).outcome, 'superseded')
})

test('an approximate value is replaced outright by the next precise webhook', () => {
  // even when the webhook is older. A fact beats a guess.
  assert.equal(getFieldState(db,'contact',1,'city').time_is_approximate, 0)
})

test('a sweep row for a record we have never seen is resolved, not duplicated', () => {
  // same three-step lookup as the webhook path — resolveRecordId, from Task 3
})

test('the sweep takes its reads from the same budget as the worker', async () => {
  const l = new RateLimiter(80)
  await runSweep(db, fetchChanged(threePages), now, l)
  assert.equal(l.used(), 3)       // one token per page, same limiter the worker uses
})
```

- [ ] **Step 2: Run them and watch them fail**

Run: `node --test tests/sweep.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/sweep.ts`**

Page with the cursor until it runs out, taking a token from the limiter before each call. The window is `now - windowHours`, fixed — **do not add a watermark**. Spec §4 says what it cost us last time.

Write one `field_history` row per field actually changed, with `source = 'reconciliation'` and a `note` saying intermediate history for the window is unavailable.

- [ ] **Step 4: Run them and watch them pass**

Run: `node --test tests/sweep.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sweep.ts tests/sweep.test.ts
git commit -m "sweep: fixed 24h window, approximate times, stated history limitation under test"
```

---

### Task 10: The demo and the README

**Objective:** One command that tells the story the brief asks about, and fails loudly if any part of it is untrue.

**Files:**
- Create: `demo.ts`, `README.md`

**Dependencies:** all of the above.

**Acceptance criteria:**
- `node demo.ts` prints every section as `OK` and exits 0.
- `node --test tests/` passes with no test depending on another's leftovers.
- The README states the Node 24 requirement and why.

The demo proves six things, in order, printing what it expected and what it got:

1. **The brief's own story.** Sales creates Ramesh; finance corrects the city; sales changes the phone at the same moment. Both edits survive, because the conflict is settled field by field.
2. **A duplicate webhook** — sent twice, applied once.
3. **An older webhook after a newer one** — ignored, and kept as evidence.
4. **A change from Salesforce is never sent back** — print `outbound_queue` as empty after a full round trip.
5. **The rate cap is enforced.** Queue 300 records against a fake capped at 100/second with the worker limited to 80, then **assert `fake.rejectedCount() === 0`**. Appendix A names this as one of the things the demo must prove, so it is a check, not a printed number.
6. **A 6-hour outage.** The fake goes down, finance keeps saving, the queue grows on disk. Then **the database handle is closed and reopened and a new `Worker` is built** — every bit of in-memory state is gone. The fake comes back, the queue drains, and the sweep recovers what Salesforce changed while it was away.

Then print the numbers from spec §11: the three paged ones (oldest pending row, oldest unprocessed event, `needs_attention` count) and the two watched-not-paged ones (`badSignatureCount()`, `nearMissStaleCount(db)`), plus calls used against the cap.

A line of output states the production cadence — the sweep runs **every 15 minutes** (spec §10) — and that the demo calls it by hand instead, because a timer in a demo only makes it slower to read.

- [ ] **Step 1: Write `demo.ts`**

It must **assert**, not just print. If a check fails, print the difference and `process.exit(1)` — a demo that prints a happy story while quietly being wrong is worse than no demo.

- [ ] **Step 2: Run it**

Run: `node demo.ts`
Expected: every section prints `OK`; exit code 0.

- [ ] **Step 3: Run the whole suite together**

Run: `node --test tests/`
Expected: PASS. Each test opens its own `:memory:` database or its own `tmpFile()`.

- [ ] **Step 4: Write `README.md`**

In this order: how to run it (two commands), the Node 24 requirement **and why** (Appendix A of the spec), what each section of the demo proves, where the design document is, and a plain list of what this is not — the two tables below, copied in.

- [ ] **Step 5: Commit**

```bash
git add demo.ts README.md
git commit -m "demo: one command that proves the graded rules, and the README"
```

---

## Known differences between the demo and the design

These go in the README. They are limits we chose, and saying them is cheaper than being caught by them.

| | Design | Demo | Does it change what is proved? |
|---|---|---|---|
| Store | PostgreSQL | `node:sqlite` | No. Same tables, same keys, same constraints. |
| Claiming a queue row | `FOR UPDATE SKIP LOCKED` | a claim column set in one `UPDATE` | No, with one worker. SQLite has no `SKIP LOCKED`. The production form is named in a comment above the query. |
| Restart | the process is killed and started again | the database handle is closed and a new `Worker` is built | Mostly. It proves the real claim — the queue is a table, not memory — because every bit of in-memory state is thrown away. It does not exercise an OS-level restart. Tested in both directions (Tasks 7 and 8). |
| Sweep cadence | every 15 minutes, on a timer | called by hand from the demo | No. The sweep has no memory between runs, so when it runs changes nothing about what it does. |
| Scale | 5,000,000 records | tens | No. Nothing in the rules depends on the row count. What it does **not** prove is the §10 throughput, which the spec already lists as unmeasured. |
| Salesforce | the real thing | our own fake | This is what the brief asks for. |

## Limits that depend on unconfirmed Salesforce capabilities

The fake implements these because the design assumes them. **If an assumption is wrong, the code does not merely slow down — it stops working.** Each is a question for the client, not something we can test our way out of.

| Assumption | What the demo does | What breaks if it is false |
|---|---|---|
| **A-3** — Salesforce can be asked for records changed since a time | `GET /changed-since` | No recovery from a lost webhook at all, short of reading all 5M records. **The most important question.** Task 9 is built entirely on this endpoint. |
| **A-3b** — that query returns whole records, not per-field history | the fake returns one record-level time | Nothing breaks; the design gets *simpler*, and the approximate-time handling in Task 3 becomes unnecessary. We assumed the worse shape on purpose. |
| **A-6** — Salesforce accepts a reference we supply on create | `409` carries back the existing id | Create retries after a timeout become unsafe: a real race where two retries both create. Task 7's "exactly one record" test and Task 8's create-race test both rest on this. |
| **A-2** — a webhook carries only the changed fields | the fake posts changed fields only | Nothing breaks. Task 3 already has the whole-record rule and Task 9 exercises it. |
| **A-4** — `occurredAt` is close to the real edit time | the fake stamps at edit time, rounded down to the second | Ordering inside Salesforce's own stream becomes unreliable. The fix is to compare a Salesforce version number instead — a small change, because we already store a time per field. |
| **A-7** — webhooks are signed | HMAC-SHA256 | Falls back to a shared secret plus a network allow-list. Weaker, still workable. |
| **A-8** — `owner` is an email address | emails throughout | Needs a user mapping table and someone to keep it current. Unbudgeted. |

## What this plan deliberately leaves out

Following spec §12, and YAGNI. None of these are oversights.

- No portal screens, no login, no HTTP API for the portal — `savePortalEdit` is called directly. The brief puts screens out of scope.
- No initial alignment of existing records. Costed in spec §12 at ~21 minutes; the blocker is a client decision, not code.
- No partitioning and no retention job. Spec §10 states both rules; implementing them needs a table that has grown.
- No batching of several records into one call. Unnecessary below ~65 saves/second.
- No second worker process. The claim column is written so that a second one would be safe, and that is as far as it goes.
- No timer around the sweep. The demo calls it directly; see "Known differences".
- No deletes. Out of scope per the brief.
