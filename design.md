# Design — two-way sync, Salesforce ↔ Tequity portal

A short overview of the approach. **The full design document, written to the
brief's required 12-section outline, is
[docs/superpowers/specs/2026-12-19-two-way-sync-design.md](docs/superpowers/specs/2026-12-19-two-way-sync-design.md)**
— that is the deliverable. This page is the map.

The decisions behind it, with the alternatives and the cost of being wrong, are
in [decision.md](decision.md).

---

## The problem, in one page

Nine fields across two record types are edited in two places: Salesforce, which
we cannot change, and a portal we built. Five million records. Either side can
change anything at any time, and both changes must survive.

Three sentences in the brief decide the whole design:

| The brief says | It forces |
|---|---|
| Two people edit **different fields** of the same record at the same moment, and both edits must survive | Conflicts are settled **per field**. A record-level rule fails the brief's own worked example. |
| "Dropping that history counts as losing a change" | History is append-only. A change that **loses** a conflict is still written down, with its real author. |
| Webhooks may arrive twice, out of order, or — during an outage — never | Idempotency, ordering by a stamped time rather than arrival, and a recovery path that does not rely on webhooks at all. |

---

## Architecture

```mermaid
flowchart LR
    SF[Salesforce<br/>we cannot change it] -->|signed webhook| IN[Inbound service]
    IN -->|store raw, then apply| DB[(PostgreSQL)]
    PORTAL[Portal save] --> DB
    DB --> OUT[Outbound worker]
    OUT -->|record API<br/>rate limited| SF
    DB -.->|reconciliation sweep<br/>every 15 min| SF
```

Two services. They never call each other. Everything between them crosses as
rows in two tables.

**The structural decision that matters:** the inbound path cannot write to the
outbound queue. That is what stops an infinite loop — not a flag someone has to
remember to check, but the shape of the code. A change arriving from Salesforce
has no route back to Salesforce.

---

## The conflict rule

Every incoming change — webhook or sweep — goes through one rule. The order of
the steps **is** the design; they are not independent.

```mermaid
flowchart TD
    S[Incoming field change] --> S1{Same value<br/>we already hold?}
    S1 -->|yes| R1[Move the clock forward<br/>if newer and precise]
    S1 -->|no| S2{Field locked by<br/>a queued edit?}
    S2 -->|yes| R2[Reject, write to history]
    S2 -->|no| S3{A value we<br/>sent recently?}
    S3 -->|yes| R3[Late echo.<br/>Reject, write to history]
    S3 -->|no| S4{Newer than<br/>what we hold?}
    S4 -->|yes| R4[Apply]
    S4 -->|no| R5[Stale.<br/>Reject, write to history]
```

Every rejection writes a history row. That is the brief's requirement that
losing a conflict is not the same as never having happened.

---

## The approaches we chose, and what we turned down

The full table of alternatives is Appendix B of the design document. The ones
that shaped the most code:

| Area | Chosen | Also considered | Why not |
|---|---|---|---|
| Conflict resolution | Newest wins, **per field** | Field ownership; Salesforce always wins | Both refuse edits the brief explicitly allows |
| Loop prevention | Inbound structurally cannot enqueue | Remember-and-suppress for N seconds | No N is right in both directions |
| Service shape | Two services, Postgres boundary | One service; two plus a broker | Opposite latency needs; a broker breaks "Node.js alone" |
| Queue granularity | One row per record, value read at send time | One row per field, value stored | Tripled the calls, and could send a value a newer edit replaced |
| Echo detection | The last **five** values sent, per field | One value; a log with expiry | One value is demonstrably not enough — see [D15](decision.md#d15-remember-the-last-five-values-sent-per-field-not-one) |
| Recovery position | Fixed 24-hour rolling window | An advancing watermark | A watermark lost in the same outage recovers nothing |
| Create safety | Our id as Salesforce's unique reference | Search before create | Extra calls, a real race, and guessing what counts as a match |
| Whole-record times | Stored, flagged approximate, never ordered on | Treated as the field's own time | A record-level time is an upper bound, not a fact |

---

## What is guaranteed, and what is not

The design separates these deliberately, because the brief's hardest parts rest
on capabilities nobody has confirmed.

**Guaranteed by the code:** per-field conflict resolution, idempotent webhooks,
correct ordering of out-of-order events, loop prevention, durability across a
restart, and the rate cap including retries.

**Depends on an unconfirmed Salesforce capability:** outage recovery (A-3 — the
"changed since" query), safe create retries (A-6 — a unique reference we
supply), and webhook authentication (A-7). Each is listed with what breaks if
it is false, in §1 of the design and in the [README](README.md).

**Not measured at all:** the throughput and storage figures in §10 and §11 are
arithmetic from stated assumptions. No load test was run — the brief puts that
out of scope, and the design says the numbers are unmeasured rather than
implying otherwise.

---

## Where the detail lives

Every section the brief asked for, in the full design document:

| Brief's section | Covers |
|---|---|
| §1 Assumptions and questions | 14 assumptions, 13 ranked questions, each with "if wrong" |
| §2 Systems and interfaces | Three parties, the boundary, both wire formats |
| §3 Subproblems in build order | 8 steps; no component added without a subproblem needing it |
| §4 The data we store | Six tables, each justified |
| §5 Inbound path | Front door, processor, the whole-record rule, failure handling |
| §6 Outbound path | Save transaction, worker, rate limit, retry classification, version check |
| §7 Both sides change one record | The rule, the tie-break, a convergence proof **and its limits** |
| §8 Duplicates and out-of-order | Primary key; per-field time comparison |
| §9 The loop rule | Structural, no timers |
| §10 The 6-hour outage | What is on disk, the drain, **27 / 30 / 36 minutes with the division shown** |
| §11 Three numbers to watch | Each with the value at which someone gets called |
| §12 What we are leaving out | 11 items, with reasons and costs |

Supporting documents:

| File | What it is |
|---|---|
| [decision.md](decision.md) | Every decision, its alternatives, and the cost if wrong |
| [docs/01-requirements.md](docs/01-requirements.md) | The requirements analysis the design was built from |
| [docs/superpowers/plans/2026-12-19-two-way-sync.md](docs/superpowers/plans/2026-12-19-two-way-sync.md) | The 10-task TDD implementation plan |
| [engineering-summary.md](engineering-summary.md) | How the work was actually done, and what was verified |
| [README.md](README.md) | How to run the demo, and how it differs from this design |
| [ai-chat-history/](ai-chat-history/) | Every AI conversation behind the work, unedited |

---

## The demo

The design describes PostgreSQL. The demo uses `node:sqlite` — same tables,
same keys, same constraints — so it runs with `npm start` and no dependencies
at all. Every difference between the two is tabled in the
[README](README.md#known-differences-between-the-demo-and-the-design) rather
than left to be discovered.
