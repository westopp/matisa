import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { Effect, Exit, Layer, ManagedRuntime, Scope } from "effect"
import { SessionId, type NewProject, type Project } from "@matisa/core"
import { ProjectsRepo, StoreLive } from "@matisa/store"
import { PtyLive, PtyManager } from "../modules/pty/pty.services.js"
import { COMMAND_PREFIX, RUN_PREFIX, SHELL_PREFIX } from "../modules/pty/pty.session.js"
import { spawnChild } from "../modules/supervisor/supervisor.spawn.js"

// ────────────────────────────────────────────────────────────────────────────
// The engine must hold a pty only while a session is live.
//
// macOS has 511 ptys for the whole machine (kern.tty.ptmx_max). node-pty 1.1.0
// leaked three fds on every spawn — a spare /dev/ptmx from posix_spawn's
// low-fd guard, the parent's copy of the slave, and the exit watcher's
// kqueue — whatever way the child ended. The engine starts one pty per project
// run, terminal pane and saved command, so a long-lived engine used up every
// pty on the machine and every start after that failed in ~50ms with no output.
//
// These cycles go through the same paths the engine uses — spawnChild +
// register for project runs, openSession for sh:/cmd: — and end each one by a
// normal exit, a crash and a kill. The fd table must come back to where it
// started, and while sessions are live it must grow by exactly one master each.
// ────────────────────────────────────────────────────────────────────────────

const dir = mkdtempSync(join(tmpdir(), "matisa-pty-fd-"))
process.env["MATISA_DB"] = join(dir, "test.db")
// A plain shell: the cycles must not depend on the user's rc files.
process.env["SHELL"] = "/bin/sh"

const CYCLES = 8

const rt = ManagedRuntime.make(PtyLive.pipe(Layer.provideMerge(StoreLive)))
const run = <A, E>(eff: Effect.Effect<A, E, PtyManager | ProjectsRepo>): Promise<A> =>
  rt.runPromise(eff)

interface FdCounts {
  readonly ptmx: number
  readonly revoked: number
  readonly kqueue: number
}

const fdCounts = (): FdCounts => {
  const lines = execFileSync("lsof", ["-p", String(process.pid)], { encoding: "utf8" }).split("\n")
  return {
    ptmx: lines.filter((l) => l.includes("/dev/ptmx")).length,
    revoked: lines.filter((l) => l.includes("(revoked)")).length,
    kqueue: lines.filter((l) => l.includes("KQUEUE")).length
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The master closes on node-pty's socket close, a tick or two after exit. */
const settledCounts = async (want: (c: FdCounts) => boolean): Promise<FdCounts> => {
  let c = fdCounts()
  for (let i = 0; i < 40 && !want(c); i++) {
    await sleep(50)
    c = fdCounts()
  }
  return c
}

const waitExited = (sessionId: string) =>
  run(
    Effect.gen(function* () {
      const pty = yield* PtyManager
      for (let i = 0; i < 200; i++) {
        if ((yield* pty.liveSessionCount(sessionId)) === 0) return
        yield* Effect.sleep("25 millis")
      }
      return yield* Effect.die(new Error(`session ${sessionId} never exited`))
    })
  )

let project: Project

before(async () => {
  project = await run(
    Effect.gen(function* () {
      const repo = yield* ProjectsRepo
      return yield* repo.create({
        name: "pty-fd-fixture",
        root: tmpdir(),
        kind: "process",
        command: { name: "run", program: "/bin/sh", args: ["-c", "exit 0"] },
        ports: []
      } as NewProject)
    })
  )
})

after(async () => {
  await rt.dispose()
  rmSync(dir, { recursive: true, force: true })
})

type Ending = "exit" | "crash" | "kill"
const ENDINGS: ReadonlyArray<Ending> = ["exit", "crash", "kill"]
const script: Record<Ending, string> = {
  exit: "echo bye; exit 0",
  crash: "echo boom; kill -SEGV $$",
  kill: "echo up; sleep 30"
}

/** One project lifetime, the way supervisor.runner drives it. */
const runCycle = (ending: Ending) =>
  run(
    Effect.gen(function* () {
      const pty = yield* PtyManager
      const scope = yield* Scope.make()
      const fixture = {
        ...project,
        command: { name: "run", program: "/bin/sh", args: ["-c", script[ending]] }
      } as Project
      const child = yield* spawnChild(fixture, {}).pipe(Scope.extend(scope))
      const sessionId = SessionId.make(`${RUN_PREFIX}${project.id}`)
      yield* pty.register({
        sessionId,
        projectId: project.id,
        kind: "run",
        pty: child.pty,
        cols: child.cols,
        rows: child.rows
      })
      if (ending === "kill") {
        yield* Effect.sleep("100 millis")
        // lifecycle.stop: closing the run scope is the graceful stop.
        yield* Scope.close(scope, Exit.void)
        yield* pty.sessionExited(sessionId, null, child.pty)
      } else {
        const exit = yield* child.awaitExit
        yield* pty.sessionExited(sessionId, exit.code, child.pty)
        yield* Scope.close(scope, Exit.void)
      }
    })
  )

/** One terminal pane (sh:) or saved command (cmd:) lifetime. */
const sessionCycle = async (prefix: string, ending: Ending): Promise<string> => {
  const sessionId = SessionId.make(`${prefix}${randomUUID()}`)
  const interactive = prefix === SHELL_PREFIX
  await run(
    Effect.gen(function* () {
      const pty = yield* PtyManager
      yield* pty.openSession({
        project,
        sessionId,
        cols: 80,
        rows: 24,
        ...(interactive && ending === "kill" ? {} : { command: script[ending] })
      })
      if (ending === "kill") {
        yield* Effect.sleep("100 millis")
        yield* pty.close(sessionId)
      }
    })
  )
  await waitExited(sessionId)
  return sessionId
}

describe("pty fd accounting", () => {
  it("project runs return every fd after exit, crash and stop", async () => {
    const start = fdCounts()
    for (const ending of ENDINGS) for (let i = 0; i < CYCLES; i++) await runCycle(ending)
    const end = await settledCounts((c) => c.ptmx <= start.ptmx && c.revoked <= start.revoked)
    assert.deepEqual(
      { ptmx: end.ptmx, revoked: end.revoked },
      { ptmx: start.ptmx, revoked: start.revoked },
      `after ${CYCLES * ENDINGS.length} runs`
    )
    assert.ok(end.kqueue <= start.kqueue + 1, `kqueue ${start.kqueue} -> ${end.kqueue}`)
  })

  it("sh: and cmd: sessions return every fd after exit, crash and close", async () => {
    const start = fdCounts()
    for (const prefix of [SHELL_PREFIX, COMMAND_PREFIX])
      for (const ending of ENDINGS) for (let i = 0; i < CYCLES; i++) await sessionCycle(prefix, ending)
    const end = await settledCounts((c) => c.ptmx <= start.ptmx && c.revoked <= start.revoked)
    assert.deepEqual(
      { ptmx: end.ptmx, revoked: end.revoked },
      { ptmx: start.ptmx, revoked: start.revoked },
      `after ${2 * CYCLES * ENDINGS.length} sessions`
    )
    assert.ok(end.kqueue <= start.kqueue + 1, `kqueue ${start.kqueue} -> ${end.kqueue}`)
  })

  it("holds exactly one master per live session", async () => {
    const start = fdCounts()
    const ids = Array.from({ length: 5 }, () => SessionId.make(`${SHELL_PREFIX}${randomUUID()}`))
    await run(
      Effect.gen(function* () {
        const pty = yield* PtyManager
        for (const sessionId of ids)
          yield* pty.openSession({ project, sessionId, cols: 80, rows: 24, command: "sleep 30" })
      })
    )
    const live = await settledCounts((c) => c.ptmx >= start.ptmx + ids.length)
    assert.equal(live.ptmx, start.ptmx + ids.length)
    await run(
      Effect.gen(function* () {
        const pty = yield* PtyManager
        for (const sessionId of ids) yield* pty.close(sessionId)
      })
    )
    for (const id of ids) await waitExited(id)
    const end = await settledCounts((c) => c.ptmx <= start.ptmx)
    assert.equal(end.ptmx, start.ptmx)
  })

  it("keeps scrollback readable after the session has exited", async () => {
    const sessionId = await sessionCycle(COMMAND_PREFIX, "exit")
    const tail = await run(
      Effect.gen(function* () {
        const pty = yield* PtyManager
        return yield* pty.scrollbackTail(SessionId.make(sessionId), 5)
      })
    )
    assert.match(tail, /bye/)
  })
})
