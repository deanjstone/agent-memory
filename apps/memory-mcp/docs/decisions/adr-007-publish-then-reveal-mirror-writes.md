---
title: ADR-007 — Mirror writes are published to origin before the live vault changes
status: accepted
date: 2026-09-30
---

# ADR-007: Mirror writes are published to origin before the live vault changes

## Context

`~/CONTEXT` has two transports for the same tracked files. Syncthing replicates the live
working tree between Windows, wsl2 and homelab within seconds. Git updates each checkout only
when something fetches: hourly on homelab, or per run.

Every mirror write — `memory_remember`, `memory_forget` and the store→files reconciler
([ADR-005](adr-005-reconciler-mirrors-non-stdio-writes.md)) — wrote into the live tree first,
then committed and pushed. For the length of that window, and for good when the push failed,
Syncthing could carry bytes to other machines that did not exist on origin. Their fast-forwards
then refused, because git will not overwrite a local change, and it counts an untracked or
modified file as one even when it is byte-identical to what is incoming.

That left the filing agent down and blocked the daily briefing commit. The failing
push path also ran `git pull --rebase` in the live tree, which left the vault mid-rebase.

## Decision

1. **Publish first.** Each mirror write takes the vault lock, fetches, and creates a scratch
   `git worktree` of the vault. The write is staged and committed there, then pushed with
   `HEAD:refs/heads/main`. A push that loses a race is rebased inside the scratch tree and
   retried once. A conflict or a second failure throws, and nothing is published.

   > **Amended by memory-mcp#148.**
   > The lock is held for the two steps that touch the live vault — the fetch and the worktree
   > entry, then the worktree cleanup and the reveal — and not for the write. Staging, the
   > vault's own check, the commit and the push all happen in the scratch worktree, which no
   > other writer can see, with the lock released; the scratch root is per async context, so
   > two writes can be in flight at once. Holding the lock over the write made every write
   > wait for every other write's file work, vault check and push: a `memory_remember`
   > queued behind a reconciler batch spent its whole 55 s lock share waiting and then
   > failed, so the memory reached the store and never the vault. A push that loses the race
   > is now the normal case rather than a rare one, so it is replayed onto the winner and
   > retried up to five attempts, and only a rejection that is not a lost race
   > (`non-fast-forward`, `fetch first`, `stale info`) fails at once. The invariant the lock
   > exists for is unchanged: no other writer runs git in the live checkout in the middle of
   > either step, and `git worktree add/remove/prune` and the fast-forward are all inside a
   > hold.
2. **Then reveal.** Only after the push succeeds is the live vault fast-forwarded to
   `origin/main`. Before merging, every incoming path whose on-disk bytes already equal
   origin's, whether tracked or untracked, is staged so the fast-forward can absorb it. A file
   that differs still blocks.
3. **A reveal that cannot happen is a warning, not an error.** Reasons: the live vault is on
   another branch, has a git operation in progress, has diverged, or a differing file blocks
   it. The write is already on origin and in the store, and the next sync or write brings the
   vault up.
4. **The scratch tree starts at the live `main` when it is ahead of `origin/main`.** That way
   unpushed local commits are published with the write, as the old in-place
   `git push origin main` did. Otherwise it starts at `origin/main`.
5. **Staging in the scratch tree is `git add -A`.** The tree starts clean, so every change in it
   belongs to the write. The old pathspec list (`02.MEMORY`, `00.INBOX`, the marker) could not
   stage the removal of a page the filing agent had moved elsewhere.

`commitContextMirror` keeps its previous in-place behaviour for any caller outside
`withPublishedVault`.

## Consequences

- Anything Syncthing can replicate from a writer's vault is already on origin. The receiving
  side's absorb step (this reveal, the filing agent in argus-config#350/#351, and
  `kb-git-sync` in homelab#107) can therefore always resolve the race.
- A write from a vault checked out on a non-main branch now lands on main instead of being
  stranded on the branch. The branch and its working tree are left untouched, and the warning
  says so. This narrows [ADR-002](adr-002-mcp-dual-write-path.md)'s branch guard, which existed
  only because `git push origin main` from another branch was a silent no-op.
- A failed push no longer leaves a local commit to retry later. It leaves nothing. The store
  still holds the row, so the reconciler writes the mirror again on its next run.
- Each write pays for a worktree checkout of the vault, about a second at a few hundred files. That is
  acceptable for a write path that runs per memory or per reconcile.
