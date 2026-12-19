# Engineering summary

How this submission was built: the decisions, the reasoning behind them, the
mistakes found along the way, and what was actually verified at the end.

The design itself is in
[docs/superpowers/specs/2026-12-19-two-way-sync-design.md](docs/superpowers/specs/2026-12-19-two-way-sync-design.md).
The unedited AI conversations are in [ai-chat-history/](ai-chat-history/).
This document is a summary of the work, kept deliberately separate from both.

---

## 1. The shape of the work

```mermaid
flowchart TD
    A[Read the brief] --> B[Requirements analysis<br/>gaps, contradictions, assumptions]
    B --> C[14 open questions<br/>answered one at a time]
    C --> D[Design document]
    D --> E{Review}
    E -->|defects found| D
    E -->|approved| F[Implementation plan<br/>10 tasks, TDD]
    F --> G[Build, task by task]
    G --> H[Whole-branch code review<br/>fresh reviewer]
    H --> I[Fix pass<br/>each fix proved by a failing test]
    I --> J[Final verification]
```

Nothing was written until the question in front of it had an answer. The design
went through five revisions before any code existed, and the code went through
one more review after it was finished.

---

## 2. Requirements analysis

The brief is nine synced fields across two record types, five million records,
a thirty-second sync target, a hard cap of 100 API calls per second, and a
six-hour outage to survive. The interesting part is not any of those numbers —
it is the sentences around them.

Three readings changed the whole design:

| What the brief says | What it forces |
|---|---|
| Two people edit **different fields** of the same record at the same moment, and both edits must survive | Conflict resolution is **per field**, not per record. A record-level "last writer wins" fails the brief's own example. |
| "Dropping that history counts as losing a change" | History is append-only. A change that **loses** a conflict is still written down, with its real author. |
| Webhooks may arrive twice, out of order, or — during an outage — never | Idempotency, ordering by a stamped time rather than arrival, and a recovery path that does not depend on webhooks at all. |

### What was unknown, and what we did about it

The brief leaves real things open. Guessing silently would have been the
failure mode, so every gap became a numbered assumption that travels with the
design — fourteen of them, A-1 through A-12 plus A-3b and A-3c. Each says what
we assume, why, and **what breaks if it is wrong**.

The most important is A-3: *Salesforce can be asked for the records that changed
since a given time.* The entire outage-recovery story rests on it. If it is
false there is no recovery short of reading all five million records, and that
is a question for the client on day one, not something testing can settle.

Fourteen open questions — history retention, actor identity, what counts
as a permanent failure, where the portal's edit time comes from — were worked
through one at a time, each with the options, a recommendation, and the cost of
being wrong. That exchange is in session 4 of the chat history.

---

## 3. Architecture

Two services with PostgreSQL as the boundary. They never call each other.

```mermaid
flowchart LR
    SF[Salesforce] -->|webhook| IN[Inbound service]
    IN -->|raw body, then apply| DB[(PostgreSQL)]
    DB --> OUT[Outbound worker]
    OUT -->|record API| SF
    PORTAL[Portal save] --> DB
    DB -.->|reconciliation sweep<br/>every 15 min| SF
```

The one structural decision that matters: **the inbound path never writes to the
outbound queue.** That is what stops an infinite loop — not a flag we remember
to check, but the shape of the code. A change arriving from Salesforce has no
route back to Salesforce, because nothing on that path can enqueue.

### Why these choices

| Decision | Why | What it costs |
|---|---|---|
| Per-field conflict resolution | The brief's own example fails without it | Six tables instead of two; a clock per field |
| Durable queue in the database, not in memory | A process restart during a six-hour outage must not lose owed work | A claim/version protocol instead of an in-process queue |
| One shared rate budget for writes, retries **and** sweep reads | A limiter that counts only first attempts breaks the 100/sec cap silently | Lower effective write throughput (~72.8/sec) |
| Fixed 24-hour reconciliation window, no watermark | A watermark that is itself lost in the outage recovers nothing | Re-reading data we already have, every 15 minutes |
| Append-only history with an `outcome` column | "Dropping that history counts as losing a change" | ~95 GB/year, stated and budgeted |

### The trade-offs we did not hide

Three things in the design are honest limits rather than solved problems, and
they are written into the document as such:

- **Convergence is not guaranteed in every case.** Section 7 lists the cases it
  does not cover, including two Salesforce edits in the same second.
- **The throughput figures are arithmetic, not measurement.** Nothing was load
  tested. The design says so.
- **A whole-record timestamp is an upper bound, not a field's own time.** It is
  stored flagged as approximate and never used to order against a precise time.

---

## 4. The conflict rule

Every incoming change — webhook or sweep — goes through one rule, in this order.
Order is the whole design; the steps are not independent.

```mermaid
flowchart TD
    S[Incoming field change] --> S1{Same value<br/>we already hold?}
    S1 -->|yes| R1[Move the clock forward<br/>if newer and precise]
    S1 -->|no| S2{Field locked by<br/>a queued edit?}
    S2 -->|yes| R2[Reject, write to history]
    S2 -->|no| S3{A value we<br/>sent recently?}
    S3 -->|yes| R3[Late echo. Reject,<br/>write to history]
    S3 -->|no| S4{Newer than<br/>what we hold?}
    S4 -->|yes| R4[Apply]
    S4 -->|no| R5[Stale. Reject,<br/>write to history]
```

Every rejection path writes to history. That is the brief's requirement that
losing a conflict is not the same as never having happened.

---

## 5. Working with AI, and where it had to be checked

The AI did the drafting. It was wrong often enough that the useful discipline
was to assume the draft was wrong until something independent said otherwise.

| How a defect was caught | Example |
|---|---|
| **A test, during the build** | A single "last value we sent" column could not catch a late echo. Save Noida → send; save Mumbai → send; Salesforce applies Noida late. The column had already moved on to Mumbai, so the stale echo was applied and Mumbai was silently reverted. Fixed by keeping the last five sent values. |
| **A fresh reviewer with no memory of writing the code** | A field's clock was advanced to a precise time but left flagged "approximate", so a later-arriving **older** event could still beat it. Reproduced with a three-event script before it was fixed. |
| **Checking a claim against the source** | The design's webhook shape was copied from the brief correctly, but the code used different field names. The brief's own sample payload got a 400. |
| **Counting, instead of trusting a sentence** | "Eight fields" — there are nine. "Five tables" — there are six. Both were in a draft; both were caught by counting. |
| **Running the command instead of reasoning about it** | A claim that an `AUTOINCREMENT` column creates an extra internal table was verified by creating one and listing the tables, rather than assumed either way. |

A test that passes is not the same as a test that proves something. One test was
named *"retries and sweep reads come out of the same budget"* and passed — but
it only called the limiter fifteen times in a loop with comments labelling some
of them "retries". It never touched the worker or the sweep. It was replaced
with one that drives both for real, and renamed to the narrower claim it
actually proves.

---

## 6. Problems found, and what was done about them

### During the design

Eight correctness problems were found and fixed across five revisions, before
any code was written. The substantial ones:

| Problem | Correction |
|---|---|
| Convergence claimed as a guarantee without proof | Proved for the cases it holds; the cases it does not cover are now listed |
| Whole-record timestamps compared against per-field times | Stored flagged approximate; never ordered against a precise time |
| A worker could mark a newer pending edit as completed | One version check in front of **all four** response paths |
| Older genuine changes vanished when they lost a conflict | Append-only history with an `outcome` of `applied` or `superseded` |
| Portal-sourced fields permanently blocked Salesforce updates | Field locking is held by a queue row, which clears when the send succeeds |

### During the build

The `last_sent_value` → `last_sent_values` defect above, found by a test that
was written before the code it tested. The specification was updated in
fourteen places to match.

### After the build

A fresh reviewer, given the whole branch and no memory of writing it, returned
**one Critical, three Important and six Minor** findings. Four Minor findings
were re-graded upward on effect rather than on how the specification was worded
— a silent merge of two Salesforce records, a permanently stranded record, a
genuine webhook lost behind a 401, and a demo that narrated something it did not
do. Eight were fixed; two were deferred and are written down.

Each fix began with a test that failed for the stated reason, and ended with the
whole suite green. The two deferred findings are recorded, not forgotten:

| Deferred | Why it is acceptable for now |
|---|---|
| The sweep's "unlocked" check is true at read time, not at apply time, so a portal save landing between the two can be reverted | Self-healing on the next sweep; bounded at one interval |
| `claimed_at` is written but never read, so it does not stop two overlapping workers claiming one row | The README already discloses the demo runs one worker |

---

## 7. Implementation and testing

Ten tasks, each one: write the failing test, watch it fail for the right reason,
write the smallest code that passes, run the whole suite, commit.

| | Task | Tests |
|---|---|---|
| 1 | Schema — six tables | 4 |
| 2 | Per-field state and append-only history | 13 |
| 3 | The inbound conflict rule | 19 |
| 4 | Fake Salesforce over real HTTP | 10 |
| 5 | Portal save and queue, in one transaction | 8 |
| 6 | One shared rate budget | 4 |
| 7 | The outbound worker | 16 |
| 8 | Webhook front door and event processing | 17 |
| 9 | Reconciliation sweep | 11 |
| 10 | Demo and README | — |
| — | Review fix regressions | 7 |

Tests were written first, without exception. The point is not the count — it is
that a test which has never been seen to fail has not proved it can catch
anything.

The regression scenarios the brief implies are each pinned by a test: a
duplicate webhook, an older webhook arriving after a newer one, a delayed echo
of our own write, two people editing different fields at the same moment, and a
restart in the middle of a six-hour outage.

### Deliberate limits

The demo uses `node:sqlite` where the design specifies PostgreSQL, runs
TypeScript natively with no build step, and has no dependencies at all. The
differences between the demo and the design are tabled in the
[README](README.md) rather than left to be discovered.

---

## 8. Final verification

Everything below was run, and the output read, at the end of the work.

| Check | Command | Result |
|---|---|---|
| Test suite | `node --test tests/` | **109 pass, 0 fail** |
| Demo | `node demo.ts` | **All checks passed** (8 sections) |
| Dependencies | `npm install` | 0 added — the project has none |
| Node version | `node --version` | v26.14.0 |

What the demo proves, section by section, is listed in the
[README](README.md#what-the-demo-proves). It exits non-zero if any check fails,
so a broken build cannot print a happy story.

**Not verified:** the throughput and storage figures in sections 10 and 11 of
the design are arithmetic from stated assumptions. No load test was run — the
brief puts that out of scope, and the design says the numbers are unmeasured
rather than implying otherwise.

---

## 9. Git history

Every commit is listed below, in order. Nothing was squashed or rewritten.

The five documentation commits at the bottom are the record of the design
settling down before any code existed. The ten above them are one per build
task. Above those sit the fix pass from the independent review, a correction to
a stale figure in the design's self-check table, this submission package, and
the line-ending fix that keeps the raw chat history byte-for-byte through a
clone. One further commit adds this corrected summary.

```
e0ed785 keep the raw chat history byte-for-byte through a checkout
b8e45e1 submission: the unedited AI chat history, and an engineering summary
628780a design: correct the drain figures in the self-check table
f48e321 review fixes: one ordering bug, the brief's wire format, and five smaller holes
ce8486f demo: one command that proves the graded rules, and the README
3ac5093 sweep: fixed 24h window, approximate times, stated history limitation under test
e43c54f inbound path: signed front door, store-then-ack, duplicate and out-of-order under test
592238d worker: one version gate, safe creates, http classification and restart recovery
ef0ab4f ratelimit: one shared budget for writes, retries and sweep reads
6982cab portal: save and queue in one transaction, version bumped on every edit
158e6dc fake salesforce: real http, real rate cap, second-rounded timestamps
6dc2f99 inbound: one rule for every incoming change, with the loop rule under test
9052691 state: per-field value, metadata and append-only history with old values
d00a24a schema: six tables, with the queue key and salesforce_id uniqueness pinned by tests
4cd8bde Implementation plan: 10 TDD tasks, no code yet
ef5bdf4 Design rev 5: close remaining correctness gaps found in review
3cb902b docs: design v4 - eight correctness and honesty fixes, architecture unchanged
19a1bd5 docs: design v3 - correctness fixes after review, architecture unchanged
908f1e9 chore: add Round 1 problem statement and requirements analysis
```
