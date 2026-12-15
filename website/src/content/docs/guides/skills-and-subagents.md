---
title: Skills & Subagents
description: Use /fusion-offload, /cross-critique, /fusion-stats, @repo-scout, @test-runner, and AGENTS.md host discipline.
---

Fusion Bridge ships reusable skills (`skills/`), leaf subagents (`agents/`), and a universal host guide (`AGENTS.md`).

## Bundled skills

| Skill | File | Purpose |
| :--- | :--- | :--- |
| `/fusion-offload` | `skills/fusion-offload/SKILL.md` | Peel off bounded subtasks (`file_paths`, `accept`, `constraints`, `escalate`) to local or low-cost tiers. |
| `/cross-critique` | `skills/cross-critique/SKILL.md` | Run adversarial multi-lens diff and plan reviews before shipping. |
| `/fusion-stats` | `skills/fusion-stats/SKILL.md` | Inspect session, 7-day, and all-time savings, avoided tokens, and model usage. |

## Bundled leaf subagents

| Subagent | File | Purpose |
| :--- | :--- | :--- |
| `@repo-scout` | `agents/repo-scout.md` | Cross-platform read-only explorer for broad symbol searches and log triage. |
| `@test-runner` | `agents/test-runner.md` | Cross-platform read-only test, typecheck, and lint runner returning concise pass/fail evidence. |

## Host agent discipline (`AGENTS.md`)

1. Treat every delegated output (`verification_needed: true`) as an unverified claim.
2. Check cited file paths, symbols, and line numbers directly in the repository.
3. Run the narrowest real test, lint, or build command to confirm changes.
