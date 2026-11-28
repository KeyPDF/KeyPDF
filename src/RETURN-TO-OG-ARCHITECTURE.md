# How to safely return to the original (pre-migration) architecture

We are migrating the save path toward **token-splice / original-bytes-preserving**
editing. If anything goes wrong, this file tells you exactly how to get back to the
**original reconstructor architecture** — the known-good state captured **before** the
migration started.

> TL;DR: `git checkout main` (then optionally delete the migration branch). The zip is a
> belt-and-suspenders fallback if git is ever damaged.

---

## The two restore points

| # | What | Identifier | Contents |
|---|------|-----------|----------|
| 1 | **Git checkpoint** (primary) | branch `main`, commit `fb8f157e` | All 48 changed code files of the current working app (dist JS + index.html + debug.html + keyfont) |
| 2 | **Zip backup** (fallback) | `keypdf-backup-pre-migration-20260627-1205.zip` | 106 files: every `dist/**/*.js` + `index.html` + `debug.html` (5.1 MB) |

Migration work happens **only** on the branch `migration-token-splice`. `main` is frozen at
the checkpoint and is never touched by migration commits.

---

## Method 1 — Git (recommended)

### A) You just want to LOOK at / run the original again (keep migration work)
```bash
git stash            # if you have uncommitted migration edits you want to keep
git checkout main    # you are now on the original architecture
```
To go back to the migration later: `git checkout migration-token-splice` (and `git stash pop`).

### B) Abandon the migration entirely and make the original the current state
```bash
git checkout main                       # original architecture
git branch -D migration-token-splice    # delete the migration branch (discards its work)
```
After this, `main` is your working branch and the migration is gone.

### C) You are ON the migration branch and want to throw away ALL uncommitted changes
```bash
git checkout -- .        # discard unstaged edits in tracked files
git checkout main        # back to the checkpoint
```

### Verify you are on the original
```bash
git rev-parse --abbrev-ref HEAD   # should print: main
git rev-parse HEAD                # should start with: fb8f157e
```

> ⚠️ Do **not** run `git clean -fd` — the vendored binaries
> (`dist/editor/vendor/tesseract/*`) are untracked and would be deleted. They were
> intentionally left out of the checkpoint commit (they don't change). They stay on disk;
> just don't `git clean` them away.

---

## Method 2 — Zip (use only if git is unusable)

The zip restores **only** the key HTML + dist JS — exactly the files the migration touches.
It does **not** contain the vendored binaries, datasets, or other assets (those are
unchanged on disk and don't need restoring).

```bash
cd "/home/tim/Documents/Keypdf(wasm-editon) copy"

# (optional) snapshot whatever you have now, in case you change your mind
zip -q current-state-before-restore.zip $(find dist -name '*.js') index.html debug.html

# overwrite the JS/HTML with the original versions
unzip -o keypdf-backup-pre-migration-20260627-1205.zip
```
`unzip -o` overwrites in place, restoring the original `index.html`, `debug.html`, and every
`dist/**/*.js`.

---

## What "original architecture" means here

The state you return to is the **reconstructor** save path: on save the page is rebuilt
from the editable model (text elements re-emitted via PDFMaker) + a rasterized text-free
background image. It is NOT pixel-perfect on untouched regions — that limitation is exactly
what the migration aims to remove — but it is the **fully working, shipped behavior** with
all of this session's table/edit fixes intact.

---

## Quick reference

```bash
# return to original, keep migration branch around
git checkout main

# return to original, delete migration branch
git checkout main && git branch -D migration-token-splice

# nuclear fallback (git broken): restore JS/HTML from zip
unzip -o keypdf-backup-pre-migration-20260627-1205.zip
```
