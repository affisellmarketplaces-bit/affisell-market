import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

/**
 * The REAL scripts/git-push-safe.mjs, run in a throwaway clone whose `origin` is a local bare repository
 * (no network). The secret scan and the sync report are stubbed: they are not what is tested here.
 */
const SCRIPT = path.resolve("scripts/git-push-safe.mjs")

let dir: string
let work: string
let bare: string
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim()
const pushSafe = (branch: string, env: Record<string, string> = {}) =>
  spawnSync("node", ["scripts/git-push-safe.mjs", branch], {
    cwd: work,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
    timeout: 60_000,
  })

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "push-safe-"))
  bare = path.join(dir, "remote.git")
  work = path.join(dir, "work")
  git(dir, "init", "-q", "--bare", "-b", "main", bare)
  git(dir, "init", "-q", "-b", "main", work)
  git(work, "config", "user.email", "t@example.test")
  git(work, "config", "user.name", "test")
  git(work, "remote", "add", "origin", bare)
  mkdirSync(path.join(work, "scripts"))
  copyFileSync(SCRIPT, path.join(work, "scripts/git-push-safe.mjs"))
  writeFileSync(path.join(work, "scripts/verify-no-secrets.mjs"), "process.exit(0)\n")
  writeFileSync(path.join(work, "scripts/git-sync-status.mjs"), "process.exit(0)\n")
  writeFileSync(path.join(work, "a.txt"), "1\n")
  git(work, "add", "-A")
  git(work, "commit", "-qm", "init")
  git(work, "push", "-q", "origin", "main")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe("push:safe", () => {
  it("a NEW branch (absent from the remote) is pushed and tracks it — it used to stop on `git fetch` (128)", () => {
    git(work, "checkout", "-qb", "feature/new")
    writeFileSync(path.join(work, "b.txt"), "2\n")
    git(work, "add", "-A")
    git(work, "commit", "-qm", "b")
    const r = pushSafe("feature/new")
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain("does not exist yet — first push")
    expect(git(bare, "rev-parse", "feature/new")).toBe(git(work, "rev-parse", "HEAD"))
    expect(git(work, "rev-parse", "--abbrev-ref", "feature/new@{upstream}")).toBe("origin/feature/new")
  })

  it("an existing branch that is up to date is pushed as before", () => {
    writeFileSync(path.join(work, "c.txt"), "3\n")
    git(work, "add", "-A")
    git(work, "commit", "-qm", "c")
    const r = pushSafe("main")
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain("Already up to date with origin/main")
    expect(git(bare, "rev-parse", "main")).toBe(git(work, "rev-parse", "HEAD"))
  })

  it("an unreachable remote is an error, never taken for a new branch", () => {
    git(work, "remote", "set-url", "origin", path.join(dir, "does-not-exist.git"))
    const r = pushSafe("main")
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("git ls-remote failed")
  })

  it("a failing secret scan still stops everything before any network call", () => {
    writeFileSync(path.join(work, "scripts/verify-no-secrets.mjs"), "console.error('secret found'); process.exit(3)\n")
    git(work, "checkout", "-qb", "feature/blocked")
    const r = pushSafe("feature/blocked")
    expect(r.status).toBe(3)
    expect(spawnSync("git", ["rev-parse", "--verify", "feature/blocked"], { cwd: bare }).status).not.toBe(0)
  })
})
