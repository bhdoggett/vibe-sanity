# Agents

This repo is one skill: `plugins/vibe-sanity/skills/vibe-sanity/SKILL.md`.
Read that file when the work on a change is done and you are asked to verify
it, for manual tests, a sanity check or a test plan, and follow it. It sends a
reviewer and a verifier to `roles/reviewer.md` and `roles/verifier.md`.
Every command in it is plain Node (22.18 or later), so any agent that can run
a shell can use it; `$SKILL` in it means that file's folder.

Tests: `node --test 'plugins/vibe-sanity/skills/vibe-sanity/page/*.test.ts'`.
