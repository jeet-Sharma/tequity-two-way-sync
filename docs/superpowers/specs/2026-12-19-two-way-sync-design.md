# Design — Two-way sync of customer and contact records

Author: Tequity Round 1 exercise
Date: 2026-12-19
Status: for review (revision 3 — architecture approved; correctness fixes applied)

This document holds the **single** list of assumptions for this project.
`docs/01-requirements.md` is the companion requirements document and points here.

---

## 1. Assumptions, and the questions I would ask before locking this design

Every assumption is written with one line on what changes if the answer goes the other way.

### Assumptions

| # | Assumption | If it is wrong |
|---|---|---|
| A-1 | **Peak edit rate is 10 saves/second across both systems**, roughly half originating in the portal (5/sec). A quiet hour is about 1/second. Reasoned from people: edits come from humans in forms, a busy person saves about once a minute, so even 500 such people give ~8/second. **A "save" is one form submission, which may touch several fields.** | Below the sustainable ceiling in §10 everything works and only the arithmetic changes. Above it the outbound queue can never drain, and we would need batched updates or a higher Salesforce limit. |
| A-2 | **A webhook carries only the changed fields**, matching the brief's sample. | §5 contains an explicit rule for the whole-record case, so this is handled rather than hoped. The cost is that whole-record payloads cannot tell us *which* field changed, so a few genuine Salesforce edits get referred to a human instead of applied. |
| A-3 | **Salesforce can be asked for records changed since a given time.** The brief does not give us this API, so it is marked as an assumption, as the brief invites. | Without it, changes made during the 6-hour outage are gone unless we compare all 5M records. Cost: 5.2 minutes with bulk reads, 17.4 hours without. **The single most important question to ask.** |
| A-3b | **That query returns whole records with one record-level change time and one actor**, not per-field history. We assume the pessimistic shape, because no bulk "changed since" read we know of returns per-field metadata. | If it returns per-field times, the §5 whole-record rule becomes unnecessary and recovery gets simpler. We would delete code, not write more. |
| A-3c | **A bulk read returns about 200 records per call.** Two headline numbers depend on this (§10, §12), so it gets its own line rather than hiding inside A-3. | At 50/call the alignment figure in §12 roughly quadruples. At 2,000/call it shrinks. Neither changes the design, only the schedule. |
| A-4 | **`occurredAt` is close enough to the real edit time** to order events within a record. | If it is the delivery time rather than the edit time, two edits seconds apart could be ordered wrongly. Fix: compare a Salesforce version number instead. Because we store a time per field, swapping *what we compare* is a small, local change. |
| A-5 | **For a portal edit, the time is the database clock at save and the actor is the logged-in session user.** The sample's `editedBy` is treated as a hint, never trusted. | If the client wants the time the form was *opened* (so a stale save is rejected with a warning), that is a different save flow plus a screen — additive work, not rework. |
| A-6 | **Salesforce accepts a unique reference supplied by us on create**, and tells us the record's id when we retry a create that already succeeded. | Without it we must search Salesforce before each retry: more API calls, a genuine race window where two retries both create, and a duplicate report for the client. This is a *different worker*, not a tweak — which is why it is question #2. |
| A-7 | **Webhooks are signed.** | If only a shared secret is available, we fall back to that plus a network allow-list. Weaker, workable. |
| A-8 | **`owner` identifies a person by email address**, matching how the brief identifies people in both sample payloads (`changedBy`, `editedBy`). | If `owner` is an opaque Salesforce user id, we need a user mapping table, a rule for users existing on only one side, and someone to maintain it. Unbudgeted work. |
| A-9 | **The two systems are already roughly aligned**, or alignment is a separate project. | Full alignment of 5M records is about 21 minutes of throttled work (§12) and needs no new component, but the *first-alignment conflict rule* is a client decision we must not invent. |
| A-10 | **Deletes genuinely do not happen**, per the brief. | Deletes reopen the whole conflict model: is a delete a field change? does a later update resurrect the record? Out of scope. |
| A-11 | **Two portal users editing the same field is resolved inside the portal**: last save wins, loser kept in history, no warning shown. | A warning is a screen, which the brief puts out of scope. It changes the save flow, not the sync design. |
| A-12 | **The 10-minute walkthrough is live on the call.** The covering email lists three deliverables (design doc, chat history, git repo); the brief adds a walkthrough under "What to submit" and says *"We will stop you at 10 minutes"*, which reads as live. | If a recording is expected, that is an extra artefact to produce before submitting. |

### Questions I would ask before locking this

Ordered by how much the answer would change the design.

1. **Can Salesforce tell us what changed in a time range, and can it give us the full change history rather than only current values?** (A-3, A-3b — decides both our recovery path and whether we can keep the history the brief requires. See §10's stated limitation.)
2. **Can we supply our own unique reference when creating a record, and does a repeat create return the existing record's id?** (A-6 — the only thing making retried creates safe)
3. **How are webhooks authenticated, and does Salesforce retry ones we fail to acknowledge?** (A-7 — if it never retries, storing before acknowledging is the only thing preventing data loss on a crash)
4. **Is `owner` an email address or a link to a user account?** (A-8 — the difference is a whole subsystem)
5. **Does `status` have a fixed set of allowed values, and the same set on both sides?** If Salesforce enforces a picklist and the portal does not, every mismatch becomes a permanent failure.
6. **On first alignment of 5M records, which side wins?** Not an engineering decision.
7. **How many records does one bulk read return?** (A-3c)
8. **What is the real peak save rate, and how many fields does a typical save touch?** (A-1 — both feed the arithmetic)
9. **Does a webhook carry changed fields or whole records?** (A-2)
10. **How is the contact's customer identified in a webhook — by Salesforce id?** (§5, §6 both need this)
11. **Is there a dedicated integration account** whose changes we can recognise in `changedBy`? A useful extra loop signal.
12. **Should a finance user be told when Salesforce permanently rejects their change?**
13. **How long must history be kept?** May be a legal decision, not ours.

---

## 2. The systems, who calls whom, the boundary, and the interface on each side

### Three parties

| Party | Owner | Role |
|---|---|---|
| Salesforce | The client | CRM. Sales users edit here. Its own database. Unchangeable by us. |
| The portal | Us (Tequity) | Operations app. Finance and customer-success users edit here. Postgres. |
| The public internet | Neither | HTTPS is the only path between the two. |

Users never cross: a sales user talks only to Salesforce, a portal user only to the portal.

### Who calls whom

```
 Sales user                         Finance / customer-success user
     |                                          |
     v                                          v
 Salesforce CRM                           Tequity portal
 (their app, their database)              (our app)
     |                                          |
     |                                          v
     |                                     Postgres
     |
     |   (A) Salesforce calls us: HTTPS webhook
     +----------------------------------->  webhook endpoint   [service 1]
     |
     |   (B) We call Salesforce: HTTPS record API
     <-----------------------------------+  sync worker        [service 2]
```

### Interface on each side

**Their side — the webhook they send us.** We assume the brief's shape, plus a signature header (A-7):

```json
{
  "eventId":       "evt_1001",
  "recordId":      "0031A00000Abc",
  "objectType":    "Contact",
  "occurredAt":    "2026-11-02T11:30:04.000Z",
  "changedBy":     "sales.user@client.example",
  "changedFields": { "phone": "+919876543210" }
}
```

**Their side — the record API we call.** Create and update on Customer and Contact; a "changed since" bulk read (A-3). Create must accept a unique reference we supply and return the record's id, including on a repeat (A-6).

**Our side — the webhook endpoint.** One HTTPS address. Replies `200` once the raw message is on disk, `401` for a bad signature, `400` for a malformed body.

### Two services, and what crosses the boundary

**We choose two services, with Postgres as the boundary.** They never call each other. Everything between them crosses as rows in two tables:

| Table | Written by | Read by | Carries |
|---|---|---|---|
| `inbound_events` | webhook endpoint | inbound processor | raw webhooks, exactly as received |
| `outbound_queue` | portal save path | sync worker | records with changes still owed to Salesforce |

Why two and not one:

- **Opposite needs.** The endpoint must answer in milliseconds; the worker must grind steadily at ~78 requests/second for half an hour. A burst of webhooks must not starve the worker.
- **Independent failure.** The worker can be restarting, or deliberately stopped during an incident, while webhooks keep arriving and keep being stored.
- **A boundary we can name.** Two tables with defined columns, not a hand-wave.
- **No new dependency.** The brief requires Node.js alone, ruling out a message broker. At ~78 requests/second, Postgres as a queue is not remotely stretched.

For the demo, both are started by one command and remain separate modules with no direct calls between them.

---

## 3. The subproblems, in build order

The ordering principle: **resolve the decisions that are expensive to reverse first, and prefer subproblems testable with no network at all.**

| Order | Subproblem | Why here |
|---|---|---|
| **0** | **Answer A-3** — can Salesforce tell us what changed since a time, and in what shape? | Not a build step, but it belongs first. §1 calls this the most important question, and a "no" changes what steps 3 and 6 must do. Front-loading risk means resolving the thing that could invalidate the design, not just coding the risky part early. |
| **1** | **Record state per field, and identity across both systems** — including the contact→customer relationship and the dependency between a portal-created customer and its contacts. | Riskiest. Every later rule reads this shape. The requirement that edits to *different fields* both survive rules out record-level versioning. All three identity problems are expensive to fix late, and none needs a network. |
| **2** | **The decision rules: duplicate, out-of-order, loop, conflict, whole-record.** | The correctness core and the graded part. Pure logic over step 1's shape, testable with no Salesforce, no HTTP and no clock tricks. The cheapest place to be wrong. |
| **3** | **The durable outbound queue, surviving restart.** | The data-loss risk. Everything before this can be rebuilt from source data; work lost here is lost for good. Deliberately before rate limiting: a correct-but-slow queue is recoverable, a fast-but-lossy one is not. |
| **4** | **Sending to Salesforce: rate limit, retry, classifying failures.** | Depends on 3. Where the 100/second cap and the temporary-versus-permanent distinction live. |
| **5** | **The inbound path end to end: signature, store, acknowledge, process.** | Depends on 2 for its rules. After the outbound path because that is where the hardest constraints bite. |
| **6** | **The reconciliation sweep.** | Depends on 5. Adds no new component — it feeds the step 5 path from a different source. |
| **7** | **What we watch, and when we wake someone.** | Last, because it measures everything above it. |

Steps 1 and 2 are roughly half the value of this project and need no infrastructure at all.

---

## 4. The data we store

Five tables.

### `customers` and `contacts` — current values

```
customers:  id (ours), salesforce_id (nullable, indexed), name, status, owner_email,
            created_at, updated_at

contacts:   id (ours), salesforce_id (nullable, indexed), full_name, phone, email,
            city, owner_email, customer_id (ours), created_at, updated_at
```

Nine synced fields in total: three on a customer, six on a contact.

`id` is ours, permanent, generated by us, and is what we send Salesforce as the unique reference on create (A-6) — which is what makes a retried create safe. `salesforce_id` is empty until Salesforce accepts the create.

`contacts.customer_id` holds **our** customer id. Salesforce names the same relationship by **its** customer id, so this field needs translation in both directions — see §5 and §6. It is the one synced field that is not a plain value.

### `field_state` — one row per field, the heart of the design

```
field_state:  record_type        ('customer' | 'contact')
              record_id          (ours)
              field_name
              changed_at         (timestamptz)
              changed_by         (email)
              source             ('portal' | 'salesforce' | 'reconciliation')
              time_is_approximate (boolean, default false)
              PRIMARY KEY (record_type, record_id, field_name)
```

Metadata only; the value lives once, in the table above. Every conflict and ordering decision is a single-row lookup here.

`source` is load-bearing, not decoration: it decides the equal-timestamp tie-break (§7) and tells the worker when its queued change has already been overtaken (§6).

**`time_is_approximate` exists because a whole-record payload does not tell us when an individual field changed.** It carries one time for the whole record, which is only an *upper bound* on when any one field changed. Writing that time into a field's `changed_at` and then treating it as precise would let a guess beat a fact. So we mark it, and §7's comparison breaks ties in favour of the precise value. The next real webhook for that field replaces the approximation with a known time.

### `field_history` — append-only, never updated, never deleted by us

```
field_history: id, record_type, record_id, field_name,
               old_value, new_value,
               changed_by, changed_at, source,
               outcome ('applied' | 'superseded'),
               caused_by_event_id (nullable)
```

**`outcome` is how a losing change still stays on record.** The brief says *"The earlier values, who made them, and when, stay on record. Dropping that history counts as losing a change."* An earlier revision skipped a stale incoming change entirely, writing nothing — so a genuine edit by a real sales person vanished without trace. Now every genuine change gets a history row; `outcome` records whether it became the current value or lost.

```
10:05  city  Delhi -> Noida   finance@client   portal      applied
10:02  city  Delhi -> Mumbai  sales@client     salesforce  superseded
```

Both edits happened, both are on record, and the second one answers "who tried to set Mumbai, and when" even though Noida won.

Echoes write no history row at all — only genuinely different values do. Otherwise every update we send would double its own history.

`source` also carries `'reconciliation'`, for rows recovered by the sweep where we know the value but not who set it (§10).

`caused_by_event_id` links a history row back to the raw webhook in `inbound_events`, so a disputed change can be shown against the exact message we received.

Volume: at a realistic 2 saves/second average across ~2.5 fields, roughly **160 million rows/year**. Postgres handles this unpartitioned for several years. Partitioning by month is the obvious next step and is listed in §12 as work we would do when the table gets large — not on day one.

### `inbound_events` — raw webhooks exactly as received

```
inbound_events: event_id (PRIMARY KEY), received_at, raw_body,
                status ('stored' | 'processed' | 'ignored' | 'failed'),
                attempts, next_attempt_at, processed_at, note
```

`event_id` as the primary key *is* the duplicate rule: a repeat insert conflicts and is discarded.

Keeping `raw_body` means a bug in our rules is recoverable — we replay the originals through fixed code.

### `outbound_queue` — records with changes owed to Salesforce

```
outbound_queue: record_type, record_id          PRIMARY KEY (both columns)
                fields_pending   (list of field names)
                version          (integer, bumped on every portal edit)
                queued_at, attempts, next_attempt_at,
                status ('pending' | 'needs_attention'),
                last_error
```

Four deliberate choices, each closing a specific bug:

- **One row per record, not per field.** A three-field save is one row and one API call. This is what makes §10's arithmetic honest; per-field rows would have tripled it.
- **The primary key is the record itself**, so one record can never have two queue rows. An earlier revision used a partial unique index limited to `status = 'pending'`, which allowed a second row to appear alongside a blocked one — two rows competing to send the same record. A plain primary key removes both the index and the bug. A new portal edit on a blocked record merges its fields in, bumps the version, and sets the status back to `pending`: the user may well have corrected whatever Salesforce refused.
- **No value is stored.** The worker reads current values at send time. A queue row is a sticky note saying *"this record needs sending"*, not a photograph of a moment that has passed. It cannot send a value a newer edit has already replaced.
- **A version counter**, which the worker reads when it claims the row:

  ```
  version unchanged after a successful send
      -> remove the fields we actually sent from fields_pending
         delete the row if the list is now empty
  version changed (a portal edit landed mid-flight)
      -> remove nothing. Leave the whole row pending and send again.
  ```

  Re-sending a field we just sent is harmless, because an update is idempotent. Without this check, a save landing during an in-flight call would be marked as sent and never actually go.

Rows are **deleted on success** — history already lives in `field_history`, so keeping them would add hundreds of thousands of rows a day and slow every claim query. Only `needs_attention` rows persist, holding Salesforce's own reason in `last_error`.

**A row is also a lock on its fields.** While a record has a queue row naming a field, incoming changes to that field are recorded but not applied (§5). That is what stops a delayed echo of our own earlier write from overwriting a newer portal edit.

### No watermark table

An earlier revision tracked how far we had caught up. The sweep (§10) uses a fixed rolling window instead, which removes the table, the advancement rule, a monitoring number, and an entire class of bug where a late-but-newer webhook pushes the marker past an unfilled gap.

---

## 5. The inbound path: webhook to database

### At the front door (service 1 — the webhook endpoint)

1. **Verify the signature.** Bad or missing → reject `401`, store nothing, count it.
2. **Check the shape.** Malformed → `400`.
3. **Insert into `inbound_events`.** On primary-key conflict (duplicate `event_id`), do nothing.
4. **Reply `200`.**

The endpoint does nothing else. It never calls Salesforce and never touches `customers`, `contacts` or `field_state`.

**We deliberately do not reject old messages.** An earlier revision did. It was wrong: the brief *guarantees* out-of-order delivery and a 6-hour outage, so a delayed webhook is normal traffic, and discarding it loses real data exactly when we can least afford it. It also bought nothing — a replayed message carries an `event_id` we already hold, so the primary key discards it, and an attacker who cannot forge the signature cannot mint a fresh one.

**On the brief's wording.** The brief says *"accept it, check it, and apply it before anything is stored."* We read that as **check before store**. We then apply **afterwards, asynchronously, on purpose** — the 30-second target accommodates it, and storing the raw body first is what makes a rules bug recoverable. We would rather state our reading plainly than argue that storing a raw message counts as applying it.

### Then, separately (the inbound processor)

The status update happens **inside the same transaction** as the change, so an event cannot be applied and then forgotten. That makes a second duplicate check in the processor unnecessary.

### One rule for every incoming change

The same four checks run for a webhook that names its changed fields (A-2), for a whole-record webhook, and for every row the reconciliation sweep returns (A-3b). The brief asks us to say what our rule does in the other case. There is no other case — there is one rule.

For each field in the payload:

```
1. SAME VALUE as ours?
      -> almost always our own echo. Write no history row.
         Advance changed_at if the incoming time is newer.
         Leave changed_by and source alone.                          done

2. Is this field LOCKED by a queue row?
      -> write a history row, outcome = 'superseded'.
         Do not change the current value.                            done

3. Is the incoming change OLDER than this field's changed_at?
      (equal -> see the tie-break in section 7)
      -> it lost. Write a history row, outcome = 'superseded'.
         Do not change the current value.                            done

4. Otherwise APPLY:
         write the new value
         field_state: changed_at          = the incoming time
                      changed_by          = the payload's actor, or 'reconciliation'
                      source              = 'salesforce' or 'reconciliation'
                      time_is_approximate = true for a whole-record payload
         history row, outcome = 'applied', with caused_by_event_id

5. NEVER queue anything outbound.          <- the loop rule, section 9
```

Four things in that are each fixing a specific failure. In order:

**Step 1 must still move the clock.** An earlier revision skipped identical values *entirely*, clock included. That froze the field's position and let a genuinely older event win afterwards, leaving the two systems disagreed with nothing to repair it:

```
10:00  phone = X  -> applied.    clock = 10:00
10:08  phone = X  -> identical -> skipped, clock STAYED at 10:00
10:05  phone = Y  -> 10:05 beats 10:00 -> APPLIED.
       We hold Y. Salesforce holds X. Forever.
```

Advancing the clock while leaving `changed_by` and `source` alone keeps the audit trail honest *and* closes the hole.

**Step 2 is what stops a delayed echo from eating a newer portal edit.** A field is locked while its record has a queue row naming it. Without this, our own echo can arrive carrying Salesforce's timestamp — which is always *later* than the portal edit that caused it — and beat a portal edit made in between:

```
10:00:00  Finance saves city = Noida           queued
10:00:03  Finance saves city = Mumbai          merged into the same row
10:00:05  Worker sends Noida. Salesforce stamps its echo 10:00:05
10:00:08  Echo arrives: value Noida, time 10:00:05
          10:00:05 beats Mumbai's 10:00:03  ->  our own old write wins
          Mumbai is gone, and nothing is left to send it
```

With step 2, `city` is locked — Mumbai is still in `fields_pending` — so the echo is recorded and discarded. Mumbai goes out on the next tick.

**What locks a field:** a queue row with status `pending` **or** `needs_attention`. A blocked row keeps its lock on purpose. If it unlocked, the next sweep would see Salesforce's value, find nothing pending, and quietly undo the finance user's change — which is precisely the work a human is supposed to be looking at.

**Step 3 writes a history row rather than discarding.** This was a real gap: an earlier revision skipped stale changes silently, so a genuine edit by a real sales person left no trace anywhere. The brief counts that as losing a change. Now the value loses but is still on record, with who set it and when.

**Step 4's `time_is_approximate` flag is the answer to "which field changed?"** A whole-record payload carries one time for the whole record. That time is an *upper bound* on when any single field changed — not the field's own time. Writing it in as if it were precise would let a guess outrank a fact later. So we mark it, §7 breaks ties in favour of precise values, and the next real webhook for that field replaces the guess with a known time.

**Note how the portal is never permanently locked out.** An earlier revision said a whole-record message may never overwrite a portal-sourced field, which would have barred Salesforce from *ever* updating a field the portal once touched. The question is not who touched it last; it is **whether our change has landed yet**. Once the queue row clears, Salesforce competes for that field on equal terms.

### Translating the contact's customer

A contact webhook names its customer by Salesforce's id. We look that id up in `customers.salesforce_id` and store our own id.

If we have never heard of that customer, we **create a stub** holding only the `salesforce_id`. The real customer webhook fills it in later through the normal per-field rules. This needs no parking area and no second retry loop.

### When processing fails

An event that throws is left `stored` with `attempts` incremented and `next_attempt_at` set, and is retried with increasing waits. After several attempts it becomes `failed` with the reason in `note`.

Without this, a single poison event — an unknown field, a picklist mismatch — would stall the processor and the portal would silently serve stale data. §11 watches for exactly that.

---

## 6. The outbound path: portal edit to Salesforce API call

### When a finance user presses Save (inside one transaction)

1. Take the **time from the database clock** and the **actor from the logged-in session**. `editedBy` in the request body is logged, never trusted.
2. For each changed field: write the value, write `field_state` with `source = 'portal'`, append to `field_history`.
3. **Upsert into `outbound_queue`** keyed on `(record_type, record_id)`: merge the changed field names into `fields_pending`, and **bump `version`**.
4. Commit. The user sees success.

Step 3 loses nothing: history was written in step 2 and is independent of what we transmit. The one real consequence is that Salesforce's own audit trail may not show intermediate values. Ours always does.

### The sync worker (service 2), in a loop

```
every tick:
  claim pending rows whose next_attempt_at has passed
    (at most one call in flight per record; different records run in parallel)
  note the row's VERSION at claim time

  read the CURRENT value of every field in fields_pending

  record has no salesforce_id       ->  CREATE, sending our id as the unique reference
  contact whose customer has no
    salesforce_id yet               ->  leave pending, try next tick
  otherwise                         ->  UPDATE, all remaining fields in ONE call
     (a relationship field is sent as the target's salesforce_id, never ours)

  on success  -> delete the row, but ONLY if version is unchanged.
                 If it changed, a portal edit landed mid-flight: leave it pending.
  on TEMPORARY error  -> attempts++, next_attempt_at = now + backoff, stay pending
  on PERMANENT error  -> status 'needs_attention', store Salesforce's reason
```

**The worker does not need to check whether Salesforce has overtaken it.** An earlier revision had it drop any field whose `source` had become `'salesforce'`. That check is now unreachable: a field named in a queue row is locked (§5 step 2), so nothing from Salesforce can change it while the row exists. The lock makes the check unnecessary, so it is gone — one less branch, and one less thing to keep in step.

**Rate limiting.** We run at a self-imposed **80 requests/second** total, 20% under the 100/second cap. Everything we send counts: updates, creates, retries, and the reconciliation sweep's reads. If Salesforce tells us to slow down, we slow down and keep the work — nothing is dropped to stay under a limit.

**Ordering is per record, with one exception.** Two updates to Ramesh must go in order; Ramesh and Sita are unrelated. The exception is that a contact's create waits for its customer's create, because until then there is no Salesforce id to point at. Everything else proceeds in parallel — essential at 5 million records, where one wedged record must block only itself.

**Temporary versus permanent.** Temporary: no connection, timeout, server error, rate-limited. Permanent: the request itself was refused — bad value, validation rule, missing permission. **When in doubt, treat it as temporary**: a long needs-attention list is annoying; silently discarded customer data is not.

**One classification that must not be got wrong.** *"A record with that reference already exists"* is a **success, not a permanent failure.** It is the expected answer when a create succeeded but its response was lost. Treating it as a refusal would park the row, leave the record with no `salesforce_id` forever, and strand every contact pointing at it. We take the id from that response, or follow up with a read by our reference.

**Creates are the only operation not naturally safe to repeat.** Setting `city = Noida` twice is harmless; creating Ramesh twice is not. Sending our own id as the unique reference is what makes a retry after a timeout safe, and the whole "never give up" promise rests on it.

---

## 7. The rule when both sides change the same record

**Newest change wins, field by field. The losing value is kept in history with its actor and time.**

For each field independently:

```
incoming.time  >  field_state.changed_at   ->  incoming wins
incoming.time  <  field_state.changed_at   ->  incoming is ignored
incoming.time  == field_state.changed_at   ->  tie-break below
```

### The tie-break

A tie-break is needed because Salesforce may round timestamps to the second. Without a stated rule the outcome would depend on luck, which we could not justify to the client.

```
incumbent time_is_approximate = true   ->  the precise incoming value wins
incumbent source = 'portal'            ->  Salesforce wins the tie
incumbent source = 'salesforce'        ->  first applied wins; ignore the tie
```

The first line is checked first: a known time always beats one we inferred from a whole-record payload. That is how an approximation gets corrected rather than entrenched.

The second line matters more than it looks. An earlier revision said simply *"Salesforce always wins ties"*, which broke ordering inside Salesforce's **own** stream: two sales edits 300 ms apart both stamped `10:00:00` would arrive out of order, the newer would apply, and the older would then overwrite it. Letting the first-applied stand when both sides of the comparison are Salesforce's fixes that.

### Worked example — the brief's own story

```
09:00  Sales creates Ramesh in Salesforce         -> portal shows Ramesh
10:00  Finance sets city = Noida in the portal    -> city:  10:00, finance, portal
11:00  Sales sets phone = +9198 in Salesforce     -> phone: 11:00, sales,  salesforce
                                                     city:  10:00, finance, portal (untouched)
```

The phone webhook names only `phone`, so only that row of `field_state` is consulted and only the phone column is written. Noida is never at risk.

### Considered and rejected: field ownership

Declaring that the portal owns `city` and Salesforce owns `phone` would make clashes impossible and remove all cross-clock comparison. We rejected it because the brief says plainly that *both sides may update*, so ownership would mean refusing edits the brief allows — solving the problem by forbidding it. We also chose the rule that keeps the door open: moving from "newest wins" to "ownership" later is a small change; the reverse is not.

### What we guarantee, and what we do not

We should not claim more than we can show, so here is the claim and its proof sketch.

**Claim: once editing stops and in-flight messages drain, both systems hold the same value for every field — except fields listed in `needs_attention`, which are shown to a human.**

Why:

1. Every portal save creates or updates a queue row for that record (§6 step 3), and that row **locks** the fields it names.
2. A locked field cannot be changed by anything arriving from Salesforce (§5 step 2). So while our change is in flight, nothing can overwrite it — not a genuine Salesforce edit, and not a delayed echo of our own earlier write.
3. A queue row's fields are cleared only when Salesforce has acknowledged the values the worker read **and** no portal edit landed mid-flight (the version check). The row is deleted when its last field clears.
4. Therefore: **no queue row for a record ⟹ Salesforce holds the latest portal value for every field of that record.**
5. Every Salesforce change arrives as a webhook, or — if that webhook is lost — is picked up by the sweep within 15 minutes (§10).
6. An unlocked field accepts an incoming change unless it is older than ours, in which case ours is already the value Salesforce holds by point 4.
7. So once saving stops and the queue empties, every field is unlocked and both sides hold the same value. ∎

The argument rests entirely on points 2 and 4. If a field could be modified while its change was in flight, or if a row could be deleted without its values having landed, the guarantee would not hold — which is why those are the two places the design is most careful.

**What we do not guarantee: that the newest edit always wins across the two systems.**

Salesforce has no conflict rule. When we send an update it simply accepts it, whatever its own timestamps say. Our "newest wins" rule governs *our* database only, and we cannot make Salesforce refuse an older value.

The exposed window is the gap between a Salesforce edit and its webhook reaching us:

```
10:00:05  Portal sets Noida      (queued)
10:00:10  Salesforce sets Delhi  (webhook in flight)
10:00:12  Our worker sends Noida -> Salesforce accepts it
10:00:13  The Delhi webhook arrives
```

Both sides end at Noida — they agree — but Delhi was newer and lost. The history keeps both values with both actors, so nothing is unrecoverable.

Closing this completely would need Salesforce to support *"apply only if the record has not changed since X"*, which the brief does not offer. Two things narrow it: the worker drops fields already overtaken (§6), and the sweep repairs disagreements within 15 minutes.

### The cases the guarantee does not cover

Stated here so they are found by us rather than by the client.

| Case | What happens | Why we accept it |
|---|---|---|
| **A field blocked in `needs_attention`** | The field stays locked and the two sides stay different until a person resolves it. | Deliberate. Unlocking it would let the next sweep quietly undo the finance user's change — the exact work the human is there to review. §11 watches the count. |
| **A Salesforce edit inside the in-flight window** | It is recorded in history as `superseded`, but our value wins in both systems even though theirs was newer. | Salesforce has no conflict rule and we cannot give it one. Nothing is unrecoverable; the value and its author are on record. |
| **History of Salesforce edits during an outage** | Current values are recovered; intermediate values are not (§10). | A-3b. The cure is a replay stream, which is question #1. |
| **An outage longer than the sweep window** | Changes older than 24 hours are not recovered. | The brief specifies 6 hours. A longer window costs more API calls and is a configuration change, not a redesign. |
| **A-3 turning out to be false** | No recovery of lost webhooks at all, short of comparing 5M records. | The single most important question to ask, and marked as such. |

**Clock drift.** Within one side, ordering is safe — one clock orders all portal edits, and one clock orders all Salesforce edits. Only a cross-system clash compares two machines, and drift matters only when it exceeds the gap between the two edits. Servers running NTP are typically within a fraction of a second against a 30-second window. We accept this, and we monitor the symptom rather than the cause — see §11.

---

## 8. Duplicate webhooks, and older webhooks arriving after newer ones

### Duplicate

`event_id` is the primary key of `inbound_events`. A repeat insert conflicts and is discarded at the front door, before any business logic runs. No timers, no bookkeeping, no cleanup job.

Behind it sits a second line of defence: even if the same change arrived under a different `event_id`, the identical-value rule (§5 step 1) makes it a no-op.

This is also why over-fetching in the sweep is free — we re-request a window we have mostly seen and let the duplicate rule discard the overlap.

### Older after newer

We compare `occurredAt` against `field_state.changed_at` **for that field**, not for the record.

```
10:00  Sales sets phone = 111   -> letter posted
10:05  Sales sets phone = 222   -> letter posted
10:06  10:05 letter arrives     -> newer -> apply 222, phone.changed_at = 10:05
10:07  10:00 letter arrives     -> 10:00 < 10:05 -> IGNORED
```

Final value `222`. Because the comparison is per field, an old `phone` event cannot drag the `city` backwards. A record-level version number would have failed this.

**Ignored events are kept**, marked `ignored` with a reason and their raw body intact. They are evidence, not rubbish — a rising count of stale-by-a-whisker rejections is our clock-drift warning (§11).

---

## 9. The rule that stops a loop

**Changes that came from Salesforce are never sent back to Salesforce.**

`outbound_queue` is written **only** by the portal save path (§6). The inbound processor writes to `customers`, `contacts`, `field_state` and `field_history`, and to nothing else. §5 step 4 is the whole rule.

```
1. Finance sets city = Noida in the portal
2. We call Salesforce: set city = Noida
3. Salesforce saves it and posts us a webhook: "city changed to Noida"
4. We receive it. The value already matches, so only the clock advances.
   Even had it differed, nothing would be queued, because inbound never queues.
   >>> The loop ends here. There is no step 5. <<<
```

The loop is not *detected and stopped*; it is **impossible by construction**. No window to tune, nothing that degrades under load.

**Why not the obvious alternative.** The common approach is to remember each update sent and ignore the matching webhook for N seconds. It is built on timing, and no N is right in both directions: too short and a slow echo restarts the loop; too long and a *genuine* Salesforce edit touching the same field shortly after ours is silently discarded. We preferred a rule with no timing in it.

**The second piece.** Loop prevention alone would leave the echo free to rewrite `changed_by`, crediting our integration account instead of the finance user — destroying the one thing the client asked for.

| Piece | What it protects |
|---|---|
| Inbound never queues outbound | stops the loop |
| Identical value changes only the clock | protects the audit trail |

**An extra signal we would take if offered.** A dedicated integration account would let us recognise echoes directly by `changedBy`. We have not designed around it, because the brief does not promise it — but it is on the questions list.

---

## 10. The 6-hour outage

### The two directions, and why only one is obvious

**Outbound — safe.** Finance keeps working. Every save writes to `outbound_queue` on disk, in the same transaction as the record itself. The worker fails, backs off, retries. Nothing is lost when Salesforce is down, and nothing is lost when *our own* process restarts — the queue is a table, not memory.

**Inbound — a hole, stated quietly in the brief.** *"Webhooks Salesforce tried to send during that window may never arrive."* Sales staff keep editing for six hours. Salesforce tries to reach us, fails, gives up. **Those messages are gone.**

```
5 Salesforce saves/sec x 21,600 sec = 108,000 changes we may never hear about
```

Left alone, our database would hold wrong data for 108,000 changes, forever, with nobody the wiser.

### How we fill it: a fixed window, not a watermark

Every 15 minutes we ask Salesforce for **everything changed in the last 24 hours** and feed the results through the §5 whole-record rule.

That is the entire recovery design. Three things fall out of it:

- **There is no outage mode.** A 24-hour window already spans a 6-hour outage, so the next routine sweep repairs it — within 15 minutes, with no special code, no trigger and no detection logic.
- **There is no watermark**, and therefore no "the marker skipped past an unfilled gap" bug. Over-fetching is free because §8 discards the overlap.
- **It repairs small gaps too** — a thirty-second hiccup, a single dropped webhook — which nobody would otherwise notice.

Cost, at A-1's rate and A-3c's page size:

```
24 hours of Salesforce changes:  5/sec x 86,400       = 432,000 records
                                 432,000 ÷ 200 per call =   2,160 calls
spread across 15 minutes:        2,160 ÷ 900 sec        =     2.4 requests/sec
```

**2.4 requests/second — about 3% of our cap**, to delete a table, a bug class, a metric and a whole recovery mode. At much higher edit rates the sweep gets expensive and we would shorten the window; at A-1's rate it is cheap.

### The limitation we must state plainly

**Recovery restores correct current values. It does not restore history.**

A-3b assumes the changed-since query returns current values only. So if a sales user changed the phone three times during the outage — `111 → 222 → 333` — we recover `333`. The two intermediate values, and who set them, are **gone**.

The brief says: *"The earlier values, who made them, and when, stay on record. Dropping that history counts as losing a change."*

So we are, strictly, failing a stated requirement for Salesforce-side changes during an outage, and we would rather say so than let it be discovered. What we do:

- Write one `field_history` row per recovered field, with `source = 'reconciliation'` and a note that intermediate history for that window is unavailable.
- Put it at the top of the questions list. The cure is a **replay stream** rather than a query — replay from where we stopped and every change arrives, not just the final state. If Salesforce exposes per-field history on selected fields, that is a partial cure too.

Portal-side history is unaffected: it is written at save time and never depends on Salesforce.

### What is on disk

| On disk | Why it matters |
|---|---|
| `outbound_queue` rows, written in the same transaction as the record | A portal edit is never acknowledged to the user unless its sync obligation is already durable |
| `inbound_events` raw bodies | Replayable if we later fix a bug in our rules |
| `field_state` | Lets a recovered change be ordered correctly against what we hold |

Nothing that matters lives in memory. A restart mid-outage loses nothing.

**How much disk does a 6-hour outage actually need?** Worth knowing, because "we keep everything" is only a safe promise if the volume is affordable.

```
outbound_queue
   at most one row per record with unsent changes
   5 saves/sec x 21,600 sec = 108,000 saves, merged to <= 108,000 records
   108,000 rows x ~200 bytes                            =  ~22 MB

field_history (portal saves, written as they happen)
   5 saves/sec x ~2.5 fields x 21,600 sec = 270,000 rows
   270,000 rows x ~300 bytes                            =  ~81 MB

inbound_events
   Salesforce is unreachable, so no webhooks arrive     =    0 MB

field_history (rows written during recovery)
   at most 108,000 recovered field changes x ~300 bytes =  ~32 MB
                                                           -------
   Total extra disk for a 6-hour outage                  ~135 MB
```

**Under 200 MB.** Nothing here needs a capacity plan; the queue is bounded by the number of *records* touched, not the number of saves, because collapsing merges repeats.

Steady state is the number worth watching instead: `field_history` grows by roughly **160 million rows, about 48 GB, per year**. That is the table §12 says we would partition once it gets large.

**One thing we deliberately do not store: the sweep's results.** A 24-hour sweep returns ~432,000 records every 15 minutes. Writing each into `inbound_events` as a raw body would cost hundreds of megabytes per sweep for data we would never replay. Sweep rows are processed in batches and discarded; only genuine changes reach `field_history`. `inbound_events` is for webhooks, which have an `event_id` worth de-duplicating and a body worth replaying.

### The arithmetic

**Step 1 — how long is the outage?**
```
6 hours x 60 x 60 = 21,600 seconds
```

**Step 2 — how much outbound work piles up?** Only portal saves are owed to Salesforce, and one save is one API call because the queue holds one row per record.
```
5 saves/second x 21,600 seconds = 108,000 calls
```

**Step 3 — how much send capacity do we have?** The cap is 100/second including retries. We run at 80/second, and the sweep takes 2.4 of those.
```
80 - 2.4 = 77.6 calls/second available for writes
```

**Step 4 — retries are load, not headroom.** Right after an outage Salesforce is often still unhealthy, which is exactly when error rates are highest. A failed call consumes budget and must be repeated.

**Step 5 — new saves keep arriving.** Finance does not stop working: 5/second.

**Step 6 — the division, at three error rates.**
```
no failures:    108,000 ÷ (77.6 x 1.00 - 5)  = 108,000 ÷ 72.6 = 1,488 s = 25 minutes
10% failures:   108,000 ÷ (77.6 x 0.90 - 5)  = 108,000 ÷ 64.8 = 1,667 s = 28 minutes
25% failures:   108,000 ÷ (77.6 x 0.75 - 5)  = 108,000 ÷ 53.2 = 2,030 s = 34 minutes
```

**Catch-up after a 6-hour outage: 25 minutes in the clean case, 28–34 minutes realistically.**

The 10% and 25% figures are illustrative, not measured — we would watch the real rate and re-derive. Showing the sensitivity is more honest than one tidy number.

Inbound recovery finishes inside the first minute and runs alongside, since it is the routine sweep.

### The maximum sustainable save rate

The queue drains only while send capacity exceeds arrivals:

```
no failures:   77.6 x 1.00  =  77.6 saves/second
10% failures:  77.6 x 0.90  =  69.8 saves/second
25% failures:  77.6 x 0.75  =  58.2 saves/second
```

**The practical ceiling is about 70 portal saves/second, not 80** — the difference is retries, which the brief tells us count against the cap. Above that the queue grows without limit, whatever we do, and the answer is batched updates or a higher limit from Salesforce.

**One number we cannot give.** How fast Postgres can *apply* 108,000 recovered records through the §5 path. We have not measured it, and it is the one part of recovery that is not bounded by the API cap. It belongs on the list of things to measure before go-live.

---

## 11. Three numbers we watch, and when we wake someone

| # | Number | Normal | Call someone when |
|---|---|---|---|
| 1 | **Age of the oldest pending row in `outbound_queue`** | under 5 seconds | **over 120 seconds** while Salesforce is reachable — 4x the 30-second promise, so we are falling behind rather than briefly busy. During a known outage it climbs by design; the alert then becomes *"draining slower than 65/second"*, meaning catch-up will overrun the estimate. |
| 2 | **Age of the oldest `inbound_events` row still `stored`** | under 10 seconds | **over 2 minutes.** This one number catches a dead processor, a poison event and a schema mismatch — all cases where the portal silently serves stale data while everything else looks healthy. |
| 3 | **Count of `needs_attention` rows** | 0 to a handful | **more than 50 in an hour, or any sudden jump.** A trickle is normal data entry. A jump means something systematic — a changed validation rule, a revoked permission, a picklist we no longer match. Each row is customer data that is in our database and not in Salesforce. |

**Watched but not paged:**

- **Failed webhook signature checks.** A security signal: either someone is probing our public endpoint, or the client rotated the secret. It earns a dashboard, not a pager, because the brief grades correctness.
- **Events ignored as stale by a small margin** (under 5 seconds). This is how we monitor **clock drift**. We cannot measure skew directly — the gap between `occurredAt` and our receive time mixes clock difference with network delay and Salesforce's own queuing, so it would read as a large meaningless number. What we *can* see is the symptom: if the two clocks drift apart, near-miss rejections start rising. That is the observable signal, and it is honest about what it measures.

---

## 12. What we are leaving out of this weekend's work

Each is work we understood and chose not to do.

| Left out | Why, and what it would cost |
|---|---|
| **Initial alignment of the 5M existing records** | Needs **no new component** — it is the §10 sweep with a wide-open window. Costed: 5,000,000 ÷ 200 per call = 25,000 calls; throttled to 20/second to leave the rest for live sync, that is **1,250 seconds ≈ 21 minutes**. We leave it out because the hard part is not the code: it is deciding **which side wins on first alignment**, and that is the client's decision. |
| **Partitioning `field_history` by month** | Right answer as the table grows past a few hundred million rows; unnecessary on day one, and a shippable service is out of scope. Flagged here so it is a known next step rather than an omission. |
| **Deletes** | Out of scope per the brief. They reopen the conflict model: is a delete a field change? does a later update resurrect the record? |
| **Warning a portal user that someone else just changed the field** | The kind behaviour, and it is screen work, which the brief puts out of scope. It changes the portal's save flow, not the sync design — additive, not rework. |
| **Telling a finance user their change was permanently rejected** | Same reason. Today it lands in `needs_attention` for an operator. A real gap, not an oversight. |
| **A Salesforce-user to portal-user mapping** | Only needed if `owner` is a user reference rather than an email (A-8). We are not inventing a subsystem on a guess. |
| **Batching several records into one API call** | Unnecessary at 5 saves/second. Becomes necessary as we approach the ~70/second ceiling. |
| **A screen for browsing history** | The data is designed for it; the screen is out of scope. |
| **Measuring Postgres apply throughput during recovery** | Named in §10 as the one number we cannot give. Needs a real database and real data. |
| **A second region, Salesforce login screens, a load test against real Salesforce** | Out of scope per the brief. Any code uses a fake Salesforce we write ourselves. |
| **A service we would actually ship** | Out of scope. The demo exists to prove the four rules. |

---

## Appendix A — Production versus the demo

The brief requires the portal to use Postgres, and also requires that any code *"run with Node.js alone. `npm install` plus that command is the upper bound."* Those pull in opposite directions, so we separate them.

| | Production | Demo |
|---|---|---|
| Store | PostgreSQL | `node:sqlite`, built into Node — nothing to install |
| Queue key | `PRIMARY KEY (record_type, record_id)` | same |
| Timestamps | `timestamptz` | ISO-8601 strings, compared as text (sortable) |
| `field_history` partitioning | a later step (§12) | not applicable |
| TypeScript | compiled in the normal build | run directly, no build step |

### Minimum Node.js version: **24.0.0**

The brief says *"TypeScript on Node.js, version 20 or newer"* and also *"it has to run with Node.js alone. `npm install` plus that command is the upper bound."* On Node 20 those two pull against each other — Node 20 cannot execute TypeScript, so it needs a compiler and a build step, which makes it three commands rather than two.

Two features decide the floor:

| Feature we rely on | Available from |
|---|---|
| `node:sqlite` (`DatabaseSync`) | Node 22.5 |
| Running `.ts` directly, no build step | Node 23.6 unflagged |

So **Node 24 LTS or newer** gives a demo that is genuinely `npm install` (which installs nothing) plus `node demo.ts`.

Both were verified on the machine this was written on, Node **26.14.0** — not assumed:

```
node:sqlite available, no npm install needed
unique constraint on (record_type, record_id): ENFORCED
TS ran natively, no build: 1
```

**This exceeds the brief's stated minimum, so it is called out rather than buried.** If the client needs Node 20 exactly, the demo swaps `node:sqlite` for a JSON file written atomically (write a temp file, rename — which is just as durable across a restart, and that restart is the only thing the demo needs to prove), and adds `typescript` as the one dependency with `npm start` doing build-then-run. That still fits "`npm install` plus that command".

The demo exists to prove four things the brief names: a duplicate, an older event after a newer one, a webhook that must not be sent back, and a pending call still there after a restart while the fake CRM is down — plus that the code enforces whatever rate cap it is given.

---

## Appendix B — Approaches considered

| Decision | Chosen | Also considered | Why not |
|---|---|---|---|
| Conflict resolution | Newest wins, per field | Field ownership | Would refuse edits the brief explicitly allows |
| | | Salesforce always wins | Contradicts the brief's own story — the finance city correction would never stick |
| Loop prevention | Inbound never queues outbound | Remember-and-suppress for N seconds | Timing-based; no N is right in both directions |
| Service shape | Two services, Postgres boundary | One service | Opposite latency needs; a webhook burst would starve the worker |
| | | Two services + message broker | Brief requires Node.js alone |
| Queue granularity | One row per record, no value stored | One row per field, value stored | Tripled the API calls and could send a value a newer edit had replaced |
| Queue uniqueness | `PRIMARY KEY (record_type, record_id)` | Partial unique index on `status='pending'` | Allowed a second row beside a blocked one — two rows racing to send the same record |
| Delayed echoes | A queue row locks its fields | Remember each value we sent and match it on return | Needs a store of sent values and a rule for when to forget them; the lock is already there and expires exactly when it should |
| A change that loses | History row with `outcome='superseded'` | Discard it silently | The brief counts a dropped earlier value as losing a change |
| Whole-record timestamps | Stored, but flagged `time_is_approximate` | Treated as the field's own time | A record-level time is an upper bound, not a fact; untagged, a guess outranks a known time later |
| Recovery position | Fixed 24-hour rolling window | Advancing watermark | A table, an advancement rule, a metric, and a gap bug — all for no benefit, since over-fetching is free |
| Create safety | Our id as Salesforce's unique reference | Search before create | Extra calls, a genuine race, and guessing what counts as a match |
| Webhook acknowledgement | Store raw, reply, process after | Process fully, then reply | Slow replies, timeouts, and no raw message to replay after a bug |
| Front-door staleness check | None | Reject messages older than N minutes | Discards legitimate delayed webhooks — which the brief guarantees — and prevents nothing the duplicate rule does not already prevent |
| Ordering signal | `occurredAt` per field | Salesforce version number | Not offered by the brief; swapping later is small and local |
| | | Arrival order | This *is* the out-of-order bug |
| Clock drift | Monitor the symptom (near-miss rejections) | Measure skew from `occurredAt` vs receive time | Mixes clock difference with network and queuing delay; the number would be meaningless |

---

## Appendix C — Checked against the brief's required outline

| Brief's required section | Where | Covered |
|---|---|---|
| 1. Assumptions and the questions you would ask | §1 | 14 assumptions, 13 ranked questions, each with "if wrong" |
| 2. Systems, who calls whom, network boundary, interface each side | §2 | Three parties, diagram, both interfaces, two services with the boundary named as two tables |
| 3. Subproblems in build order; components only when needed | §3 | 7 steps plus a step 0; ordering principle stated; no component introduced without a subproblem |
| 4. The data you store | §4 | Five tables, each justified; the deleted watermark explained |
| 5. Inbound path, webhook to database | §5 | Front door, processor, whole-record rule, relationship translation, failure path |
| 6. Outbound path, portal edit to Salesforce call | §6 | Save transaction, worker loop, rate limit, retry classification, version check |
| 7. Rule when both sides change the same record | §7 | Newest-wins per field, tie-break, worked example, rejected alternative, **and an explicit convergence claim with its limits** |
| 8. Duplicate webhook; older webhook after a newer one | §8 | Primary key for duplicates; per-field time comparison for ordering |
| 9. The rule that stops a loop | §9 | Structural, no timers; plus the audit-trail half |
| 10. The 6-hour outage: what is on disk, how you drain it, minutes of arithmetic | §10 | Both directions, what is on disk, the sweep, **25 / 28 / 34 minutes with the division shown**, sustainable ceiling, and the stated history limitation |
| 11. Three numbers you would watch, and when you call someone | §11 | Three with thresholds, plus two watched-not-paged including the clock-drift signal |
| 12. What you are leaving out | §12 | Eleven items with reasons and costs |

Also addressed where the brief asks for it outside the outline: *"say what your rule does in the other case"* for whole-record webhooks (§5); *"say which you choose and what crosses the boundary"* for one service or two (§2); *"state the rate you assume and use it in the arithmetic"* (A-1, §10); *"if you need an API this note does not give you, mark it as an assumption"* (A-3, A-3b, A-3c, A-6, A-7).
