# Requirements — Two-way sync of customer and contact records

Status: superseded in part. Assumptions and open questions now live in the design document (see section 8).
This file remains the record of what the brief demands, and of the gaps found while reading it.
Source: Round 1 problem statement (HTML brief) + covering email.
Date: 2026-12-19

---

## 1. The project in simple words

A client has two places where the same people are stored.

- **Salesforce** — the sales team's CRM. Sales staff edit records here.
- **The portal** — an app Tequity built. Finance and customer-success staff edit records here. It stores data in Postgres.

The same person exists in both. A sales rep creates a customer in Salesforce; the portal must show it. A finance user fixes the billing city in the portal; Salesforce must show the new city. Later a sales rep changes the phone in Salesforce; the portal must show the new phone **and still have the city the finance user set**.

On top of that, the client wants the **history**: who changed the phone, who changed the city, and when. A later edit must not erase the record that an earlier edit happened.

So the job is: **keep two separate databases agreeing with each other, in both directions, without losing anyone's work, and keep a full trail of who did what.**

We build and own only our side. Salesforce exists already and does not change for us.

### Why this is harder than "copy the record across"

Five things make it hard:

1. **Both sides can write.** There is no single master. Either side can create or update.
2. **Messages repeat.** Salesforce may send us the same webhook twice.
3. **Messages arrive out of order.** A change made at 10:00 can land after a change made at 10:05.
4. **Echo loops.** We push an edit to Salesforce; Salesforce then tells us about that same edit. If we treat it as new and push it back, it bounces forever.
5. **Salesforce can disappear for 6 hours.** Our queued work has to survive that *and* survive our own process restarting, then catch up without breaking a 100-requests-per-second cap.

### The point most designs get wrong

The brief says two edits to **different fields of the same record** must both survive, while two edits to the **same field** need one winner plus kept history.

That rules out versioning the record as a whole ("whoever saved last wins the record"). It forces tracking at the **field** level: each field carries its own last-change time, who changed it, and which system it came from.

---

## 2. Who talks to whom

| From | To | How | Direction |
|---|---|---|---|
| Salesforce | Our webhook endpoint | HTTPS webhook, Salesforce initiates | Inbound |
| Our sync worker | Salesforce record API | HTTPS create/update, we initiate | Outbound |
| Sales user | Salesforce only | UI | — |
| Finance / CS user | Portal only | UI | — |

Users never cross over. Neither system shares a database with the other. HTTPS is the only path.

---

## 3. Scope

### In scope
- Customers and contacts, two-way sync.
- Only these fields — **nine in total**, three on a customer and six on a contact:
  - **Customer:** name, status, owner
  - **Contact:** full name, phone, email, city, owner, the customer it belongs to
- Create and update, from either side.
- Change history (who, what, when, from which system).
- Handling duplicates, out-of-order events, loops, and a 6-hour outage.

### Out of scope (stated by the brief)
- Deletes
- Salesforce login / auth screens
- A visual user interface
- A second region
- A load test against real Salesforce
- A production-grade shippable service

Any code written uses a **fake Salesforce** we write ourselves.

---

## 4. Functional requirements

| ID | Requirement |
|---|---|
| FR-1 | A create or update in Salesforce becomes visible in the portal's Postgres database. |
| FR-2 | A create or update in the portal becomes visible in Salesforce. |
| FR-3 | Both sides may create records. Both sides may update records. |
| FR-4 | Receiving the same webhook twice must leave the data exactly as receiving it once would. |
| FR-5 | An event that describes an older change, arriving after a newer change, must not overwrite the newer value. |
| FR-6 | An update we send to Salesforce must not bounce back and forth forever. |
| FR-7 | When two edits touch **different fields** of the same record, both edits survive. |
| FR-8 | When two edits touch the **same field**, exactly one value is current, and the losing value stays on record with its actor and time. |
| FR-9 | For every field change we must be able to answer: what was the value, who set it, when, and from which system. |
| FR-10 | Work queued for Salesforce must still exist after our own process restarts. |
| FR-11 | We must be able to link a record in Salesforce to the matching row in Postgres (identity mapping, including records created on our side before Salesforce has an ID for them). |
| FR-12 | A webhook must be checked (authenticity and shape) before anything is stored. |
| FR-13 | If Salesforce tells us to slow down, we slow down and keep the work — we do not drop it. |

---

## 5. Non-functional requirements

| ID | Requirement | Value |
|---|---|---|
| NFR-1 | Sync latency while both systems are up | ≤ 30 seconds, worst case. Normal should be well under. **The design meets this for the normal path and names four cases where it cannot — see the design document §10, "When the 30-second promise does not hold". The important one: a lost webhook is only noticed by the reconciliation sweep, so its worst case is the sweep interval, currently 15 minutes.** |
| NFR-2 | Outbound request cap to Salesforce | ≤ 100 requests/second, **including retries** |
| NFR-3 | Inbound webhook volume | Not capped by NFR-2 |
| NFR-4 | Production data volume | 5,000,000 records (customers + contacts combined) |
| NFR-5 | Salesforce outage to design for | 6 hours unreachable |
| NFR-6 | Durability | Pending outbound work survives process restart |
| NFR-7 | Catch-up after outage | Drain as fast as the rate limit allows; time must be computed and shown |
| NFR-8 | Runtime (if code is written) | TypeScript on Node.js 20+; runs with Node alone; `npm install` + one command |

Note: NFR-1 (30s) applies only while both systems are up. Catch-up after an outage is measured separately under NFR-7.

---

## 6. Data we must hold (requirement level, not schema)

- The record itself (the fields in §3), as currently agreed.
- The link between a Salesforce record ID and our own record ID.
- Per field: last-changed time, who changed it, and which system it came from.
- A history of past field values with actor and time (never overwritten).
- Pending outbound work, stored durably.
- A record of which inbound events we have already processed (so duplicates are detectable).

---

## 7. The four rules the brief explicitly grades

These must each have a stated rule in the design document:

1. **Duplicate webhook** — same event delivered twice.
2. **Out-of-order change** — an older change arriving after a newer one.
3. **Sync loop** — our own update coming back to us as a webhook.
4. **6-hour Salesforce outage** — what is on disk, how we drain it, and the arithmetic in minutes.

---

## 8. Assumptions and open questions

**These now live in one place: [the design document](superpowers/specs/2026-12-19-two-way-sync-design.md), section 1.**

This document originally carried its own numbered list. Two independent reviews
found that the two lists had drifted — the same labels (`A-1`…`A-10`) meant
different things in each file, and one said "our server clock" where the other
said "the database clock". Rather than keep two lists in step, there is now one.

The design document's section 1 holds **14 assumptions**, each with one line on
what changes if the answer goes the other way, and **13 questions** ranked by how
much the answer would change the design.

The five the brief itself flags as silent are all answered there:

| The brief asks | Answered as |
|---|---|
| Peak and quiet edit rates | A-1 — 10 saves/sec peak, ~1/sec quiet, 5/sec from the portal |
| Changed fields or whole record? | A-2 — changed fields, with an explicit rule for the other case |
| Can we query what changed during the outage? | A-3 / A-3b — assumed yes, returning current values only |
| Two portal users on one field | A-11 — last save wins, loser kept in history, no warning screen |
| What orders a portal edit, with no time field? | A-5 — the database clock at save; the session user, not `editedBy` |

The three assumptions to lead with are **A-3, A-6 and A-7** — all three describe
Salesforce APIs the brief never confirmed, and each one failing changes a
different part of the design.

The design document also carries a table splitting **behaviour we can guarantee
from what the brief confirms** (duplicates, ordering, no loops, restart
durability, the rate cap, portal history) from **behaviour that depends on an
unconfirmed Salesforce capability** (recovering lost webhooks, converging after
an outage, safe create retries, rejecting forged webhooks). See §7, "Guaranteed,
versus dependent on an unconfirmed Salesforce capability".

The sharpest version of that split: **if no webhook is ever lost, the design needs
no unconfirmed API at all. The moment one is lost — which the brief says will
happen — recovery rests entirely on A-3.**

## 9. Gaps and tensions found in the brief

| # | Observation | Why it matters |
|---|---|---|
| 1 | **Email lists 3 deliverables; the brief lists 4.** The email asks for design doc, AI chat history, git repo. The brief adds a "10-minute walkthrough". | The brief's own wording ("We will stop you at 10 minutes and ask questions") reads as a live presentation on the call. Treated as live — see A-12. |
| 2 | **"The current value of a field is the one we can justify"** is deliberately vague. | There is no single correct conflict rule. We must pick one, name the field it keys on, and defend it. |
| 3 | **30-second target vs 100 req/sec cap vs 5M records.** | These three numbers only hold together at a modest edit rate. The arithmetic must be shown, not asserted. |
| 4 | **No peak edit rate is given**, yet the outage arithmetic depends entirely on it. | We must state the assumption and use it consistently — see A-1. |
| 5 | **The portal edit sample has no timestamp**, but ordering requires one. | We must decide where the time comes from and write it down — see A-5. |
| 6 | **Loop prevention vs. legitimate echo.** Suppressing "our own" update is required, but over-suppressing would drop a real Salesforce edit that happened to follow ours closely. | The loop rule must be precise about what it suppresses and for how long. |
| 7 | **Initial backfill is never mentioned**, but 5M records have to arrive somehow. | Possibly out of scope, but worth asking — costed in the design document §12. |
| 8 | **"Owner" exists on both objects** with no definition. | Could be a plain string or a cross-system user reference — see A-8 and question 4. |
| 9 | **Webhook authenticity is implied, never specified.** The brief says "check it... before anything is stored" but not how. | Treated as an assumption — see A-7. |
| 10 | **No git repo existed at project start.** | The brief grades the commit trail and forbids squashing. Commits must start now and track the thinking, not be added at the end. |

---

## 10. Deliverables and submission checklist

| # | Item | Required | Notes |
|---|---|---|---|
| 1 | Design document | Yes | Main piece. Must follow the brief's 12-point outline, with Assumptions & Questions at the top. |
| 2 | Full AI chat history, unedited | Yes | Every chat, every prompt, every reply. No trimming, no cleanup, wrong turns left in. |
| 3 | Git repository with every commit | Yes | No squashing. Messages should say what was decided. |
| 4 | Code demo | Optional — **we are doing it** | TypeScript, Node 20+, fake Salesforce, one command from fresh checkout. Must demonstrate the four rules and must enforce whatever rate cap it is given. |
| 5 | 10-minute walkthrough | Live, on the call | Assumptions and open questions first, then the diagram, then the rules, then the arithmetic. |

Submission: Reply All on the email thread, within 24 hours of receipt or before the interview call, whichever is earlier.

### The design document must contain the brief's 12 sections
1. Assumptions and open questions
2. Systems, who calls whom, network boundary, interface on each side
3. Subproblems in build order (name subproblems first; add components only when a subproblem needs one)
4. Data stored
5. Inbound path: webhook → our database
6. Outbound path: portal edit → Salesforce API call
7. Rule when both sides change the same record
8. Rule for duplicates, and for an older webhook arriving after a newer one
9. Rule that stops a loop
10. The 6-hour outage: what's on disk, how we drain it, the arithmetic in minutes
11. Three numbers to watch, and the value at which you call someone
12. What is being left out of this weekend's work

---

## 11. How this will be graded

The brief names three things:

1. **How the problem is broken into subproblems** — the order must show which part is risky and why it is taken first.
2. **How the system and its components are designed** — systems, callers, network boundary, and interfaces must be explicit; the rules for outage, duplicates, out-of-order and loops must be specific; the numbers must add up.
3. **How the AI assistant is prompted, and how the thinking develops** — chats and commits must show the path from first question to final design, including at least one place of genuine pushback.

A code demo that contradicts the document will be raised on the call. No code at all will not be.
