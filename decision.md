# Decision record

Every significant decision behind this submission, with the options that were
on the table, the one chosen, and **what it costs if the reasoning turns out to
be wrong**.

This is a gathering, not a new argument. The reasoning lives in
[the design document](docs/superpowers/specs/2026-12-19-two-way-sync-design.md);
this file puts the decisions in one place so they can be read without reading
all of it.

Decisions are grouped by when they were taken: before the design was locked,
during the build, and after the independent review.

---

## A. Decisions that shaped the architecture

### D1 — Conflicts are settled per field, not per record

| | |
|---|---|
| **Chosen** | Newest wins, **per field** |
| **Also considered** | Field ownership (each side owns certain fields); Salesforce always wins |
| **Why** | Field ownership would refuse edits the brief explicitly allows. "Salesforce always wins" contradicts the brief's own story — the finance user's city correction would never stick. |
| **Cost if wrong** | None available. This one is forced: a record-level rule fails the worked example printed in the brief. |

This is the decision everything else is built on. A clock per field, a history
row per field, and six tables instead of two all follow from it.

### D2 — Two services, with PostgreSQL as the boundary

| | |
|---|---|
| **Chosen** | Two services that never call each other; everything between them crosses as rows in two tables |
| **Also considered** | One service; two services plus a message broker |
| **Why** | The two halves have opposite latency needs — a webhook burst would starve the outbound worker inside one process. A broker is ruled out: the brief requires Node.js alone. |
| **Cost if wrong** | Two processes to run and watch instead of one. If the edit rate turned out far lower than A-1 assumes, one service would have been simpler. |

### D3 — The outbound queue lives in the database, not in memory

| | |
|---|---|
| **Chosen** | A durable table, claimed with a version check |
| **Also considered** | An in-process queue |
| **Why** | A process restart during the six-hour outage must not lose work that is already owed. The brief makes restart-during-outage a graded scenario. |
| **Cost if wrong** | A claim-and-version protocol instead of a few lines of array handling, and a database write on every save. |

### D4 — One row per record in the queue, with no value stored

| | |
|---|---|
| **Chosen** | `PRIMARY KEY (record_type, record_id)`, field **names** pending, values read at send time |
| **Also considered** | One row per field, with the value stored |
| **Why** | Per-field rows tripled the API calls, and a stored value could be sent after a newer edit had already replaced it. |
| **Cost if wrong** | Several fields of one record always go in one call, so one permanently-failing field parks the whole record. |

### D5 — The queue's uniqueness is a primary key, not a partial index

| | |
|---|---|
| **Chosen** | `PRIMARY KEY (record_type, record_id)` |
| **Also considered** | A partial unique index on `status = 'pending'` |
| **Why** | The partial index allowed a second row to exist beside a blocked one — two rows racing to send the same record. |
| **Cost if wrong** | A parked row blocks new edits to that record from getting their own row; they merge into the parked one instead. |

### D6 — One shared rate budget for writes, retries **and** sweep reads

| | |
|---|---|
| **Chosen** | A single limiter every outgoing call passes through |
| **Also considered** | Counting only first attempts |
| **Why** | A limiter that does not count retries breaks the brief's 100/second cap silently, which is the worst way to break it. |
| **Cost if wrong** | Lower effective write throughput — about 72.8 writes/second after the sweep takes its 7.2. |

### D7 — Recovery uses a fixed 24-hour window, not a watermark

| | |
|---|---|
| **Chosen** | Every 15 minutes, ask for everything changed in the last 24 hours |
| **Also considered** | An advancing watermark remembering where we got to |
| **Why** | A watermark adds a table, an advancement rule, a metric and a gap bug — and a watermark lost in the same outage recovers nothing. Over-fetching is free here. |
| **Cost if wrong** | Re-reading data we already have, forever: 7.2 requests/second, about 9% of the cap, plus roughly 5,800 database lookups a second for five minutes in every fifteen. That last figure is **unmeasured**. |

### D8 — A change that loses a conflict is still written down

| | |
|---|---|
| **Chosen** | Append-only history, with `outcome` of `applied` or `superseded` |
| **Also considered** | Discarding the loser silently |
| **Why** | The brief says plainly that dropping that history counts as losing a change. |
| **Cost if wrong** | About 315 million rows and 95 GB a year. Budgeted in §4, with monthly partitioning named as the next step. |

### D9 — The loop is stopped by structure, not by a timer

| | |
|---|---|
| **Chosen** | The inbound path physically cannot write to the outbound queue |
| **Also considered** | Remember what we sent and suppress it for N seconds |
| **Why** | Any N is wrong in one direction or the other. A rule enforced by the shape of the code cannot be forgotten. |
| **Cost if wrong** | None found. This is the cheapest decision in the document. |

### D10 — Our own id is the unique reference on create

| | |
|---|---|
| **Chosen** | Supply our record id as Salesforce's unique reference (A-6) |
| **Also considered** | Search Salesforce before every create |
| **Why** | Searching costs extra calls, introduces a genuine race, and requires guessing what counts as a match. |
| **Cost if wrong** | **High, and it is the second most important question for the client.** Without it, a create retried after a timeout can make two records. |

### D11 — Store the webhook, reply, then process

| | |
|---|---|
| **Chosen** | Write the raw body to disk, answer `200`, apply it later |
| **Also considered** | Apply it fully, then reply |
| **Why** | Processing first means slow replies and timeouts, and leaves no raw message to replay after a bug is found. |
| **Cost if wrong** | The portal can serve a value that is a few seconds stale. §11 watches exactly that gap. |

### D12 — No staleness check at the front door

| | |
|---|---|
| **Chosen** | Accept a webhook however old it is |
| **Also considered** | Reject messages older than N minutes |
| **Why** | It would discard legitimate delayed webhooks, which the brief **guarantees** happen, and prevents nothing the duplicate rule does not already prevent. |
| **Cost if wrong** | A very old replayed message is accepted and then correctly judged stale by the conflict rule. No harm. |

### D13 — A whole-record time is never compared against a field time

| | |
|---|---|
| **Chosen** | Store it flagged `time_is_approximate`; never order on it |
| **Also considered** | Treat it as the field's own time |
| **Why** | A record-level time is an **upper bound**, not a fact. Untagged, a guess outranks a known time later. |
| **Cost if wrong** | Sweep-recovered values apply without a time comparison, so a sweep can briefly overwrite a value it should not. Self-healing within one interval. |

### D14 — Clock drift is monitored by its symptom

| | |
|---|---|
| **Chosen** | Watch near-miss stale rejections (under 5 seconds) |
| **Also considered** | Measure skew as `occurredAt` minus receive time |
| **Why** | That subtraction mixes clock difference with network delay and Salesforce's own queuing. The number would be meaningless. |
| **Cost if wrong** | We see drift only once it starts causing rejections, not before. |

---

## B. Decisions taken during the build

### D15 — Remember the last **five** values sent per field, not one

Found by a test, before the code it tested existed.

| | |
|---|---|
| **The failure** | Save Noida → sent. Save Mumbai → sent, and the single column now says "Mumbai". Salesforce applies Noida late and stamps the echo **after** Mumbai's save. The column has moved on, the echo is not recognised, and **Mumbai is silently reverted**. |
| **Chosen** | A bounded list of the last five values sent per field |
| **Also considered** | One value only; a log with a time-based expiry |
| **Why** | One value is demonstrably not enough. A bounded list has nothing to expire, so no window length has to be guessed. |
| **Cost if wrong** | A rare false positive — a genuine Salesforce change that happens to restore a value we sent recently is ignored. The sweep repairs it. |

The design document was updated in fourteen places to match.

### D16 — `applyChange` throws when the record row is missing

| | |
|---|---|
| **Chosen** | Creating rows belongs to `resolveRecordId`; `applyChange` refuses |
| **Also considered** | Let `applyChange` create the row silently |
| **Why** | Silent creation would hide a missing-resolve bug — exactly the duplicate-record bug the review later found in a different form. |
| **Cost if wrong** | A little more setup in each test. No production behaviour depends on it. |

---

## C. Decisions taken after the independent review

A fresh reviewer, given the whole branch and no memory of writing it, returned
**one Critical, three Important and six Minor** findings.

### D17 — Re-grade four Minor findings upward, on effect

| | |
|---|---|
| **Chosen** | Grade by what a person actually gets, not by whether the spec named the input |
| **Why** | A reviewer who marks something Minor because the specification was silent has graded the specification, not the effect. |
| **The four** | A silent merge of two Salesforce records; a permanently stranded record; a genuine webhook lost behind a `401`; a demo that narrated something it did not do. |
| **Cost if wrong** | Four fixes and four tests that a stricter reading would have deferred. |

**Eight findings were fixed, each with a test that failed first. Two were
deferred**, and are written down rather than forgotten:

| Deferred | Why it is acceptable |
|---|---|
| The sweep's "unlocked" check is true at read time, not apply time, so a portal save landing between the two can be reverted | Self-healing on the next sweep; bounded at one interval |
| `claimed_at` is written but never read, so it does not stop two overlapping workers claiming one row | The README already discloses that the demo runs one worker |

### D18 — Accept both wire formats at the door

| | |
|---|---|
| **The finding** | The brief's own sample webhook uses `objectType` and `changedFields`. Our endpoint required `recordType` and `fields`, and answered **`400`** to the brief's own payload. |
| **Chosen** | One `normalizeEvent` at the door accepts either spelling and turns it into one shape |
| **Also considered** | Migrate every test and the fake to the brief's names |
| **Why** | The brief's shape is now accepted and tested, which is what matters; the alias costs one small function. |
| **Cost if wrong** | One alias path to explain on the call. |

### D19 — Keep the raw chat history byte-for-byte

| | |
|---|---|
| **The finding** | Git's line-ending conversion rewrote every LF to CRLF on checkout, making the exported history **5,896 bytes larger** than the original. |
| **Chosen** | `.gitattributes` marks the raw export non-text |
| **Why** | The brief asks for history that is unedited. A file the clone silently rewrites is not that. |
| **Verified** | Cloned and hashed: byte-identical. |

---

## D. Decisions that were the client's to make, not ours

Thirteen questions are ranked in §1 of the design by how much the answer would
change the design. These are **not** decided here, on purpose:

| Question | Why we did not decide it |
|---|---|
| Can Salesforce be asked what changed in a time range? (A-3) | The whole recovery path rests on it. Without it there is no recovery short of reading all 5M records. **The most important question.** |
| Does a repeat create return the existing record's id? (A-6) | The only thing that makes a retried create safe |
| On first alignment of 5M records, which side wins? | Not an engineering decision |
| Is `owner` an email or a user account? (A-8) | The difference is a whole subsystem, and we will not invent one on a guess |
| How long must history be kept? | May be a legal decision |

Each one carries a line in §1 saying what changes if the answer goes the other
way. None of them were guessed silently.
