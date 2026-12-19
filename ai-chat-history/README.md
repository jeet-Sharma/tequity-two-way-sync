# AI chat history

The complete, unedited record of the AI conversations behind this submission.

The brief asks for the full chat history. This folder is that, in two forms:

| Folder | What it is |
|---|---|
| `raw/` | The original session files, copied byte for byte. Nothing added, nothing taken out. This is the record. |
| `transcripts/` | The same conversations rendered as readable Markdown, so they can be read without a JSON viewer. |

`raw/` is the authority. If the two ever disagree, `raw/` is right.

## The sessions

Work on this assessment ran across four sessions, in two working folders. Both
are included.

| # | Transcript | Original file | What happened in it |
|---|---|---|---|
| 1 | [01-first-read-of-the-brief.md](transcripts/01-first-read-of-the-brief.md) | `7d87dc7b-…jsonl` | First read of the brief. Working out what the hard constraints actually mean, with examples. |
| 2 | [02-ai-first-engineering-approach.md](transcripts/02-ai-first-engineering-approach.md) | `c753e1e1-…jsonl` | Approaching the same assessment as an AI-first engineering exercise. |
| 3 | [03-approaches-and-planning.md](transcripts/03-approaches-and-planning.md) | `23392e7a-…jsonl` | Possible approaches, and how to plan the requirement. |
| 4 | [04-requirements-design-build.md](transcripts/04-requirements-design-build.md) | `69f38352-…jsonl` | The main one. Requirements analysis, 14 clarifying questions, five design revisions, the implementation plan, the full TDD build, and the final code review with its fix pass. |

Sessions 1–3 happened in an earlier folder (`D:\TeuityAssessment`) before the
work moved to `D:\tequity_project`, which is why they are separate files. They
are the same assessment.

## Reading the transcripts

- `## User` — what was typed.
- `## Assistant` — what the model replied.
- `## System note` — injected by the tool, not typed by a person.
- Collapsed `thinking`, `tool call` and `tool result` sections — expand them to
  see the model's reasoning and every command it ran, with the real output.

Nothing is summarised or shortened in the rendering. Long tool output is
collapsed, not cut.

## Sub-agent conversations

`raw/subagents/` holds the transcripts of the separate AI agents this work
dispatched — the planning reviewer, the architecture reviewer, and the final
whole-branch code reviewer whose findings produced commit `f48e321`. They are
part of the record: several real defects came out of them.

## One limit worth stating

Session 4's file is written as the session runs, so it cannot contain the very
last exchange — the one that produced this folder. Everything up to and
including the review fix pass is there.
