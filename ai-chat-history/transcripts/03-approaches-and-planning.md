# Session 3 — possible approaches and how to plan the requirement

Rendered from `23392e7a-eca1-4022-9bab-31427ef3eada.jsonl` — 74 records.

This is a readable rendering. The byte-for-byte original is in `../raw/`.

---

## User · 2026-12-09T09:51:01.593Z

read this file and give me possible approaches using AI first Engineering  . how can plan this reuirement

## Assistant · 2026-12-09T09:52:03.543Z

<details><summary>thinking</summary>

```

```

</details>

## Assistant · 2026-12-09T09:52:04.605Z

<details><summary>tool call: <code>PowerShell</code></summary>

```json
{
  "command": "Get-ChildItem -Force -Recurse -Depth 2 | Select-Object FullName, Length | Format-Table -AutoSize",
  "description": "List files in the assessment directory"
}
```

</details>

<details><summary>tool result</summary>

```
FullName                                          Length
--------                                          ------
D:\TeuityAssessment\Round1-Problem Statement.html  42894
```

</details>

## Assistant · 2026-12-09T09:52:10.896Z

<details><summary>thinking</summary>

```

```

</details>

## Assistant · 2026-12-09T09:53:06.945Z

Empty folder apart from the brief — so you're starting clean. I read it fully. Here's what it actually asks for, the real design choices, and a plan.

## First: what is actually being graded

The brief says it twice, so take it literally:

1. **Decomposition order** — which subproblem is riskiest and why you take it first.
2. **The design** — four specific rules (duplicate, out-of-order, loop, 6h outage) plus arithmetic that closes.
3. **Your AI chat history and commits** — unedited, wrong turns included, with a place you can point at and say "here I pushed back."

Item 3 is unusual and it's where most candidates lose. A clean transcript of "build the sync" → accept answer is explicitly called a weak submission. So the AI-first plan isn't just how you go fast; **the transcript is a deliverable you are designing on purpose.**

Also note: code is optional and *"bringing no code will not come up on the call."* But a demo that contradicts the doc *will*. So code is high-upside, high-risk — only build it if it proves the four rules exactly as written.

---

## Part 1 — Design approaches worth considering

### A. The conflict + history model (the crux)

| Approach | Verdict |
|---|---|
| **Whole-record last-writer-wins** | Reject. Brief explicitly requires edits to *different fields* of the same record to both survive. Worth one paragraph in the doc as "considered and rejected" — it shows you read the constraint. |
| **Per-field LWW register** — each field carries `value, updated_at, updated_by, source` | **Recommend.** Different fields merge trivially. Same field → highest timestamp wins, deterministic tiebreak. Converges without coordination. |
| **Event-sourced record** — append every change, current state is a fold over the log | Strongest on paper, handles out-of-order by re-folding. But it's a bigger build and you must justify projection cost over 5M records. Good as the "if we needed stronger guarantees" alternative. |

The per-field register **gives you the history requirement for free** if you write every applied *and rejected* change into an append-only `field_change_log`. That matters: the brief says "the fact of an earlier edit stays on record after a later edit," and "dropping that history counts as losing a change." A late-arriving older event doesn't move the current value, but it still gets logged. That one sentence answers requirement #3 and the out-of-order rule at the same time.

Tiebreak must be deterministic or the two sides diverge: `(timestamp, source_priority, eventId)`.

### B. Ordering authority — the question the brief is baiting you with

Two separate clocks, and the brief points at it directly ("the sample has no time field").

- **Salesforce side:** `occurredAt`. But the honest answer is that `SystemModstamp` on the record is the real authority, and `occurredAt` is the event's claim about it. Two sub-options:
  - *Trust the webhook payload* — cheap, no API call.
  - *Treat the webhook as a signal only, then re-read the record* — correct, but every inbound event now costs an outbound API call against your 100 rps cap. **This trade is worth a paragraph.** It's the kind of thing they'll probe on the call.
- **Portal side:** you must stamp it yourself. Stamp at commit (`clock_timestamp()` in the writing transaction), not at form render, not in the browser. Actor comes from the authenticated session, never from the request body.
- **Cross-system skew** is the risk. State the assumption (NTP, skew under ~1s) and say what breaks if it's wrong — that's exactly the "one sentence on what would change" they ask for.

### C. Loop prevention — layer three mechanisms, lead with the invariant

1. **The invariant (the real answer):** apply-then-compare. If applying an inbound change doesn't alter our stored value, it emits no outbound event. The loop terminates after one hop *by construction*, regardless of tagging. Lead with this — it's a convergence argument, not a hack.
2. **Integration-user filter (cheap):** our writes to Salesforce go as a dedicated integration user. A webhook with `changedBy == integration@…` is recorded for audit and never re-emitted. The sample payload already has `changedBy`, so this costs nothing.
3. **Echo table (belt and braces):** on outbound send, record `(recordId, field, value_hash)` with a short TTL; a matching inbound within the window is suppressed.

Presenting it as invariant → filter → safety net reads much better than "we add a flag."

### D. Duplicates

`processed_events(event_id PRIMARY KEY)`, inserted **in the same transaction** as the apply, `ON CONFLICT DO NOTHING`. That converts at-least-once delivery into exactly-once *effect*. Mention retention (partition by day, drop after N days) — at 5M records nobody expects an unbounded table.

### E. Durable outbound

**Transactional outbox.** The portal edit and the outbox row commit together in one Postgres transaction. Worker reads with `FOR UPDATE SKIP LOCKED`. That single choice answers "pending calls must still be there after our own process restarts" — the queue *is* a table, there's nothing in memory to lose.

Three things to layer on:
- **Token bucket** at 100 rps, counting retries. Run at ~80 to leave headroom. Honor `429`/`Retry-After` and keep the work.
- **Per-record serialization** (advisory lock or hash-partitioned workers) so you never send an older edit after a newer one for the same record.
- **Coalescing** — during the outage, 50 edits to one record collapse into one send of current state. This is the single biggest lever on your drain arithmetic, and it's where you demonstrate numeric thinking.

### F. The arithmetic — where submissions separate

Pick your numbers and show the division. Something like: 20 edits/sec peak total, ~30% portal-origin → 6 outbound/sec. Outage = 6 × 21,600 s = **129,600 queued edits**. With coalescing at ~2.5 edits per record → ~52,000 distinct records. Drain at 80 rps minus 6 rps of live traffic = 74 effective → 52,000 ÷ 74 ≈ **703 s ≈ 12 minutes**. Without coalescing: 129,600 ÷ 74 ≈ 29 minutes. Showing both makes the coalescing decision self-justifying.

Then do the one they're really testing — **the inbound side of the outage.** Webhooks sent during those 6 hours may never arrive, so you need a watermark delta query against Salesforce. If you *can't* get one, the fallback is reconciling all 5M records: 5,000,000 ÷ 100 = 50,000 s ≈ **13.9 hours** to recover from a 6-hour outage. That number not closing is the point. It converts open question #3 from a checkbox into a hard dependency, and it's the strongest single paragraph you can write.

### G. Identity — the subproblem most people skip

"Both sides may create." So when the portal creates a contact, how does Salesforce know it's not a new one on retry? Answer: generate an external ID portal-side and use Salesforce **upsert by external ID**, which makes creates idempotent under retry. Without this, every outbound retry during the outage drain risks duplicating records. I'd put this **first** in the subproblem order precisely because it's the one that looks boring and isn't.

---

## Part 2 — The AI-first plan

The goal is that your transcript reads as engineering, not as dictation.

### Five prompting patterns that produce gradeable evidence

1. **Options-then-kill.** Ask for three conflict models with trade-offs, pick one, make the AI argue *for the one you rejected*, then rebut it. Two dead options documented = the "how you decide" evidence.
2. **Adversarial second pass.** In a *separate* prompt: *"Here is my design. Find three sequences of events where it loses an edit or diverges."* Then fix what's real and push back on what isn't. This is where your "place I pushed back" comes from — and it's genuine, because AI will hand you at least one wrong objection.
3. **Make the AI do arithmetic, then recompute it yourself.** It will get a drain calculation subtly wrong — wrong denominator, forgetting live traffic during drain, or dropping coalescing. Catching that *in the transcript* is worth more than the correct number.
4. **Invariants before components.** Write the rules as plain-English invariants first ("an apply that changes nothing emits nothing"), and only then ask what components they imply. The brief says this explicitly: *"Name the subproblems first. Add a component only when a subproblem needs it."* Prompting in that order makes the transcript match the required outline.
5. **Executable spec, if you do the code.** Turn the four rules into four tests against a fake CRM you write. Let the simulator contradict the doc, then fix the doc. A commit that says "simulator showed out-of-order rule drops the audit row; rule amended" is the best single artifact you can produce.

### Four-hour budget

| Time | Work | Commits |
|---|---|---|
| 0:00–0:30 | `git init`. Assumptions + open questions list first (brief says put it at the top). Doc skeleton matching their 12-point outline. | 3–4 |
| 0:30–1:15 | Subproblem decomposition, ordered by risk. Data model. | 3–4 |
| 1:15–2:15 | The four rules as invariants + the conflict model. Adversarial pass here. | 4–5 |
| 2:15–2:45 | Arithmetic: drain, coalescing, the 13.9-hour reconciliation number. | 2 |
| 2:45–3:30 | *Optional* code: fake CRM + four scenarios, one `npm start` demo. | 4–6 |
| 3:30–4:00 | Three metrics + alert thresholds, out-of-scope section, export chats. | 2–3 |

Commit per decision, with the decision in the message — *"choose per-field LWW over event sourcing: history requirement met without projection cost at 5M rows."* Never `git commit -m "final"`. They said so.

### On the optional code

Build it only if you can hit all four checks: duplicate ignored, older-after-newer logged but not applied, our own echo not re-sent, and **a pending call surviving process restart with the fake CRM down**. That last one is the one that proves the outbox is on disk, and it's the one they named as a likely live request. If you're running short on time, skip the code entirely — they said it won't be held against you, and a demo that disagrees with your doc actively hurts.

---

Want me to start executing this — initialize the repo and draft the assumptions/open-questions section plus the subproblem decomposition as the first commits? I'd keep the design doc as a markdown file in the repo so the commit history shows it being built section by section.

## User · 2026-12-09T09:56:00.990Z

explain  in easiest way

## Assistant · 2026-12-09T09:56:06.106Z

<details><summary>thinking</summary>

```

```

</details>

## Assistant · 2026-12-09T09:56:45.994Z

## The problem in plain words

Two notebooks hold the same list of people.

- Notebook A is **Salesforce**. Sales people write in it.
- Notebook B is **your portal** (a Postgres database). Finance people write in it.

When someone writes in one notebook, the other must get the same words within 30 seconds. Nobody is allowed to look at both notebooks at once — they only talk over the internet.

Two rules make it hard:
- **Nothing may be lost.** If finance fixed the city and sales changed the phone, both changes must survive, and you must still be able to see who did what and when.
- **No ping-pong.** When you copy a change into Salesforce, Salesforce tells you "something changed!" — and you must not copy that back again forever.

---

## Who talks to who

- Salesforce changes → **Salesforce phones you.** (A webhook: it sends a message to a web address you own.)
- Portal changes → **you phone Salesforce.** (You call their API.)

You can only make **100 calls per second** to Salesforce. That's the speed limit, and it includes retries.

---

## The four hard bits, and the simple fix for each

### 1. The same message arrives twice

Salesforce might send `evt_1001` two times.

**Fix:** keep a list of message IDs you've already handled. Before doing anything, check the list. Seen it? Throw it away. Write the ID to the list **in the same database save** as the change itself — so it's impossible to do one without the other.

### 2. Messages arrive in the wrong order

The phone change from 11:30 arrives *after* the phone change from 11:32.

**Fix:** store a timestamp **next to every single field**, not just on the record.

So instead of one row per contact, each field remembers: *what the value is, when it was set, and who set it.*

```
phone  = "+9198..."  set 11:32  by sales.user
city   = "Noida"     set 11:31  by finance.user
```

Now when the old 11:30 message turns up, you compare: 11:30 is older than 11:32, so **don't change the phone**. But still write it into a history table, because the brief says old edits must stay on record.

This same trick also solves "two people edited the same record." Different fields? Both just save — they don't touch each other. Same field? Newest timestamp wins, older one goes to history.

### 3. Ping-pong (the loop)

You send the new city to Salesforce. Salesforce says "the city changed!" and phones you back. If you act on that, you send it again. Forever.

**Three layers, simplest first:**

- **The main one:** before sending anything out, check if the value actually changed. Salesforce is telling you the city is "Noida" — but your database already says "Noida". Nothing changed, so there's nothing to send. The loop dies by itself after one bounce.
- **The cheap filter:** make your own writes to Salesforce use a special login, like `integration@client.com`. If a webhook arrives saying `changedBy: integration@…`, you know it's your own echo. Record it for history, send nothing.
- **The safety net:** keep a short list of "things I just sent." If a matching message bounces back within a minute, ignore it.

### 4. Salesforce is down for 6 hours

Two separate problems here, and most people only notice the first one.

**Going out (your edits → Salesforce):** you can't send anything for 6 hours. So **don't try to send directly.** When a finance user saves the form, write two things to Postgres in one save: the change itself, and a "please send this" row in a waiting list (an **outbox** table).

A separate worker reads that waiting list and does the sending. If Salesforce is down, rows just pile up in the table. If your server crashes and restarts, **nothing is lost** — the waiting list is in the database, not in memory. That's the whole trick.

**Coming back (Salesforce's edits → you):** this is the nastier one. The webhooks Salesforce tried to send during those 6 hours **may never arrive**. They're just gone. So you need to ask Salesforce: *"show me everything that changed since 2pm."* If Salesforce can't answer that question, you have a real problem — see the maths below.

---

## The maths, with small numbers

Pick an edit rate and say so. Let's assume **20 edits a second** at busy times, and about **6 of those** come from the portal (the rest come from Salesforce).

**How much piles up in 6 hours?**

```
6 hours = 21,600 seconds
6 edits/sec × 21,600 = 129,600 waiting edits
```

**But you can squash them.** If the same contact was edited 5 times during the outage, you don't need to send 5 updates — just send what it looks like now. Say that cuts it to about 2.5 edits per contact:

```
129,600 ÷ 2.5 = ~52,000 contacts to send
```

**How long to clear it?** You're allowed 100 calls/sec, but run at 80 to be safe. New edits are still coming in at 6/sec, so you really only have 74/sec spare:

```
52,000 ÷ 74 = ~703 seconds = about 12 minutes
```

Without squashing it would be `129,600 ÷ 74 = ~29 minutes`. That difference is why squashing is worth doing.

**Now the scary number.** If Salesforce *can't* tell you what changed during those 6 hours, your only option is to check all 5 million records one by one:

```
5,000,000 ÷ 100 per second = 50,000 seconds = about 14 hours
```

**Fourteen hours to recover from a six-hour outage.** It never catches up. Write that number down — it proves that "can we ask Salesforce what changed?" isn't a nice-to-have question, it's something the design depends on.

---

## How to use AI while doing this

They are reading your chat history. A single prompt saying "build the sync" followed by copy-paste is marked as a weak submission. So work like this:

- **Ask for options, not answers.** "Give me three ways to handle conflicts, with the downside of each." Then pick one and write down why the other two died.
- **Ask the AI to attack its own design.** In a fresh message: *"Here's my design. Find three ways it loses an edit."* It will find one real hole and one fake one. Fixing the real one and arguing back on the fake one is exactly the "where did you push back?" moment they want.
- **Never trust its maths.** Redo every division yourself. It will drop the live traffic, or forget the squashing. Catching that in the chat looks better than the right answer appearing from nowhere.
- **Rules before boxes.** Write the plain-English rules first, then ask what components they need. The brief literally asks for this order.
- **Commit often, with real messages.** "Chose per-field timestamps over event sourcing — simpler and still keeps history" is a good message. "final" is not.

---

## Four-hour plan

| Time | Do this |
|---|---|
| First 30 min | Start the git repo. Write the assumptions and open questions. Set up the document headings. |
| 30 min – 1h15 | List the subproblems in the order you'd build them, riskiest first. Design the tables. |
| 1h15 – 2h15 | Write the four rules. Then let the AI attack them and fix what breaks. |
| 2h15 – 2h45 | The arithmetic above. |
| 2h45 – 3h30 | Optional code — only if you can demo all four rules. |
| Last 30 min | Three things you'd monitor, what you're leaving out, export the chats. |

**On the code:** it's optional and they said skipping it won't count against you. But a demo that does something *different* from your document will definitely come up on the call. So either build it properly or don't build it at all.

---

One thing I'd flag that's easy to miss: the brief says **both sides can create records**. If the portal creates a new contact and the send is retried after a timeout, you could end up with two copies in Salesforce. The fix is to generate your own ID for the record and use Salesforce's "upsert" (update-or-create) instead of plain "create". It's boring, which is why it gets forgotten — I'd put it first in your list of subproblems.

Want me to set up the repo and start drafting the document, beginning with the assumptions and open-questions section?

## User · 2026-12-09T10:14:30.949Z

4. Salesforce is down for 6 hours
 can u explain more  simplest way this problem

## Assistant · 2026-12-09T10:14:36.543Z

<details><summary>thinking</summary>

```

```

</details>

## Assistant · 2026-12-09T10:15:11.004Z

## Picture it as a shop that closes

Salesforce is a shop you deliver parcels to, and that also sends you letters.

At **2:00 PM**, the shop shuts. Not "closed for lunch" — the shutter is down, nobody answers, for **6 hours**. It reopens at **8:00 PM**.

Two different things break, and they break in opposite directions.

---

## Problem 1: Your parcels can't be delivered

A finance user changes a city at 2:05 PM. You try to call Salesforce. No answer.

**The naive way (broken):**

```
Finance clicks Save
   → save to Postgres
   → immediately call Salesforce
   → fails
   → keep retrying in memory
```

Why this breaks: those retries are sitting in your program's memory. If your server restarts at 4 PM — a deploy, a crash, anything — **everything in memory is gone**. Four hours of edits vanish. Nobody notices until a customer complains months later.

The brief calls this out directly: *"Pending calls to Salesforce must still be there after our own process restarts."*

**The fix: write it down instead of remembering it.**

When finance clicks Save, you save **two rows in one go**:

```
Row 1 (the contacts table):  city = "Noida"
Row 2 (the outbox table):    "TODO: tell Salesforce about contact 0031A, city"
```

Both in a single database transaction, meaning both get saved or neither does. You can never end up with the change saved but the reminder missing.

Then a **separate worker** does the actual sending. It reads the outbox table, tries Salesforce, and only deletes the row once Salesforce says OK.

Now when Salesforce is down, the outbox table just grows:

```
2:05 PM   1 row waiting
3:00 PM   ~19,000 rows waiting
8:00 PM   ~129,000 rows waiting
```

And if your server restarts at 4 PM? The worker starts up, looks at the outbox table, and the rows are all still there. **Nothing was in memory, so nothing could be lost.**

That's the entire idea. It's called the **outbox pattern**, and the one-line version is: *a to-do list on disk, not in your head.*

---

## Problem 2: Their letters are lost forever

This is the one people miss.

During those same 6 hours, **sales people keep working**. They change phone numbers in Salesforce. Salesforce tries to post a webhook to you each time.

But here's the thing — depending on how it's set up, those webhooks might not survive either. The brief says it plainly:

> *"Webhooks Salesforce tried to send during that window may never arrive."*

So when the shop reopens at 8 PM, you're not getting those letters. They were never sent, or they were thrown away. **You simply don't know that 40,000 records changed.**

And notice the asymmetry — this one is **not your fault and not in your control.** Your outbox solved your side. Nothing you build can recover a message that was never sent.

**The only fix is to ask.**

At 8 PM, you call Salesforce and say: *"Give me every record where the last-modified time is after 2:00 PM."*

For that to work, you need to have been keeping a bookmark — a **watermark**:

```
last_successful_sync = 2026-12-09 14:00:00
```

Every time you process something successfully, you move the bookmark forward. After the outage, you ask Salesforce for everything after the bookmark, process it, and move the bookmark to now.

**But this depends on Salesforce letting you ask that question.** That's why the brief lists it as an open question:

> *"Can we ask Salesforce for records that changed during the 6 hours, or are those changes gone unless we already have them?"*

---

## Why that question is so important

Suppose the answer is **no** — you can't ask. Then your only option is to check **every single record** to see if it differs from yours.

You have 5 million records, and you can make 100 calls per second:

```
5,000,000 ÷ 100 = 50,000 seconds
50,000 ÷ 3,600 = about 14 hours
```

**A 6-hour outage would take 14 hours to recover from.** And during those 14 hours, new edits keep arriving, so you fall further behind. You never catch up.

Compare that with the answer being **yes**:

```
~52,000 changed records ÷ 74 per second = about 12 minutes
```

**12 minutes versus 14 hours.** Same outage. The only difference is whether Salesforce can answer "what changed since 2 PM."

That's why it belongs in your assumptions section with a sentence saying what happens if the answer goes the other way. It isn't a detail — the design stands or falls on it.

---

## The timeline, end to end

| Time | What happens |
|---|---|
| **2:00 PM** | Salesforce goes down. |
| **2:00–8:00** | Portal edits keep saving fine. Users see no errors. The outbox table grows to ~129,000 rows. Meanwhile sales keep editing in Salesforce, and those webhooks are being lost. |
| **4:00 PM** | Your server restarts. The worker wakes up, reads the outbox table, everything is still there. It keeps retrying. |
| **8:00 PM** | Salesforce comes back. |
| **8:00–8:12** | **Outbound drain.** The worker sends the backlog at 80 calls/sec. Squash repeat edits to the same record into one send. Done in ~12 minutes. |
| **8:00–8:15** | **Inbound catch-up.** Ask Salesforce for everything changed since the 2 PM bookmark. Apply it using the same timestamp rules as normal. |
| **8:15 PM** | Both sides match again. |

---

## Three details that make it actually work

**Slow down politely.** While retrying for 6 hours, don't hammer Salesforce every second. Back off — wait 1s, then 2s, 4s, 8s, up to a minute. And if Salesforce ever replies "429, slow down," obey it but **keep the work** — never throw a row away because you were rate-limited.

**Squash duplicates on the way out.** If contact `0031A` was edited 5 times during the outage, don't send 5 updates. Send what it looks like right now. One call instead of five. This is what turns 29 minutes into 12.

**Don't drain at full speed.** You're allowed 100/sec, but new live edits are also coming in at ~6/sec. If you use all 100 on the backlog, today's edits queue behind yesterday's. Run the drain at ~74/sec and leave room for live traffic.

---

The thing to say on the call, if you say nothing else about the outage:

> *"The outbox table means my side can't lose anything, even across a restart. But it can't recover webhooks Salesforce never sent — for that I need a 'what changed since' query. If I can't have one, recovery goes from 12 minutes to 14 hours and never catches up."*

That sentence shows you understood both directions, and that you know which half you don't control.
