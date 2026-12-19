# Two-way sync: Salesforce ↔ Tequity portal

A working demo of the design in
[docs/superpowers/specs/2026-12-19-two-way-sync-design.md](docs/superpowers/specs/2026-12-19-two-way-sync-design.md).

The requirements it was built from are in
[docs/01-requirements.md](docs/01-requirements.md), and the task-by-task
plan in
[docs/superpowers/plans/2026-12-19-two-way-sync.md](docs/superpowers/plans/2026-12-19-two-way-sync.md).

## Run it

```
npm start        # the demo: one command, prints OK or FAIL for every rule
npm test         # the test suite
```

That is all. There are no dependencies to install — `npm install` adds
nothing — and there is no build step.

## Why Node 24 or newer

Two reasons, both about running TypeScript with Node alone:

1. **`node:sqlite`.** The demo needs a real database with real
   transactions and real constraints. Node ships one. Nothing to install.
2. **TypeScript without a build step.** Node runs `.ts` files directly by
   stripping the types.

Type-stripping is **erasable syntax only**: no `enum`, and no parameter
properties (`constructor(private db: Db)`). The code avoids both on
purpose. Checked on **v26.14.0**.

## What the demo proves

Each section prints the story in plain English, then checks it.

| | Section | What it proves |
|---|---|---|
| 1 | The brief's own story | Two people edit two different fields of the same record at the same moment. **Both edits survive**, and the author of each is still recorded. Conflicts are settled field by field, not record by record. |
| 2 | The same webhook twice | A duplicate is stored once and applied once. `event_id` is the primary key. |
| 3 | An older webhook after a newer one | The newer value stands. The older one is **still written to history** — losing a conflict is not the same as never having happened. |
| 4 | A change from Salesforce is never sent back | The inbound path does not write to the outbound queue. The loop cannot start, by construction, rather than by a flag we remember to check. |
| 5 | A late echo cannot revert a newer edit | Salesforce echoes back a value we sent two edits ago. We recognise our own handwriting and keep the newer edit. |
| 6 | The rate cap, retries included | 300+ calls go out and Salesforce rejects **none** of them. Retries share the same budget. |
| 7 | A 6-hour outage and a restart | Work queued before the outage survives a process restart, drains afterwards, and a change that happened in Salesforce **while we could not hear about it** is recovered by the ordinary sweep. |
| 8 | The numbers we would watch | The five figures from §11 of the design, read straight out of the database. |

## Code

| File | What it holds |
|---|---|
| `src/db.ts` | The six tables, and the nine fields we sync |
| `src/state.ts` | Writing a field: value, per-field clock, history |
| `src/inbound.ts` | The conflict rule — six steps, in order |
| `src/portal.ts` | A portal save: write the fields, queue one row |
| `src/outbound.ts` | The worker that drains the queue |
| `src/webhook.ts` | The front door: signature, store, 200 |
| `src/processor.ts` | Applying stored events, with retries |
| `src/sweep.ts` | Reconciliation over a 24-hour window |
| `src/ratelimit.ts` | One shared budget for every outgoing call |
| `src/fake-salesforce.ts` | Salesforce, as the brief asks us to fake it |

## Known differences between the demo and the design

These are limits we chose. Saying them is cheaper than being caught by them.

| | Design | Demo | Does it change what is proved? |
|---|---|---|---|
| Store | PostgreSQL | `node:sqlite` | No. Same tables, same keys, same constraints. |
| Claiming a queue row | `FOR UPDATE SKIP LOCKED` | a claim column set in one `UPDATE` | No, with one worker. SQLite has no `SKIP LOCKED`. The production form is named in a comment above the query. |
| Restart | the process is killed and started again | the database handle is closed and a new `Worker` is built | Mostly. It proves the real claim — the queue is a table, not memory — because every bit of in-memory state is thrown away. It does not exercise an OS-level restart. Tested in both directions. |
| Sweep cadence | every 15 minutes, on a timer | called by hand from the demo | No. The sweep has no memory between runs, so when it runs changes nothing about what it does. |
| Scale | 5,000,000 records | tens | No. Nothing in the rules depends on the row count. What it does **not** prove is the §10 throughput, which the design already lists as unmeasured. |
| Salesforce | the real thing | our own fake | This is what the brief asks for. |

## Limits that depend on unconfirmed Salesforce capabilities

The fake implements these because the design assumes them. **If an
assumption is wrong, the code does not merely slow down — it stops
working.** Each is a question for the client, not something we can test
our way out of.

| Assumption | What the demo does | What breaks if it is false |
|---|---|---|
| **A-3** — Salesforce can be asked for records changed since a time | `GET /changed-since` | No recovery from a lost webhook at all, short of reading all 5M records. **The most important question.** The whole sweep is built on this endpoint. |
| **A-3b** — that query returns whole records, not per-field history | the fake returns one record-level time | Nothing breaks; the design gets *simpler*, and the approximate-time handling becomes unnecessary. We assumed the worse shape on purpose. |
| **A-6** — Salesforce accepts a reference we supply on create | `409` carries back the existing id | Create retries after a timeout become unsafe: a real race where two retries both create. The "exactly one record" and create-race tests both rest on this. |
| **A-2** — a webhook carries only the changed fields | the fake posts changed fields only | Nothing breaks. The conflict rule already handles whole records, and the sweep exercises it. |
| **A-4** — `occurredAt` is close to the real edit time | the fake stamps at edit time, rounded down to the second | Ordering inside Salesforce's own stream becomes unreliable. The fix is to compare a Salesforce version number instead — a small change, because we already store a time per field. |
| **A-7** — webhooks are signed | HMAC-SHA256 | Falls back to a shared secret plus a network allow-list. Weaker, still workable. |
| **A-8** — `owner` is an email address | emails throughout | Needs a user mapping table and someone to keep it current. Unbudgeted. |

## Out of scope, on purpose

Deletes, login screens, a user interface, a second region, and a real
load test. The brief puts all five outside the exercise, and the design
says so in its own words.
