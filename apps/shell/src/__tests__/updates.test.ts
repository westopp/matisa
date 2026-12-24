import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createUpdates, type UpdateState, type UpdaterCheckResult } from "../updates.js"

// A stand-in for electron-updater: each call to checkForUpdates returns a
// promise the test settles by hand, so "a press while a check is running" is a
// real overlap rather than two checks that happen to finish in order.
const harness = (enabled = true) => {
  const published: Array<UpdateState> = []
  const pending: Array<{ resolve: (r: UpdaterCheckResult | null) => void; reject: (e: Error) => void }> = []
  const updates = createUpdates({
    enabled,
    currentVersion: "0.2.1",
    checkForUpdates: () =>
      new Promise((resolve, reject) => {
        pending.push({ resolve, reject })
      }),
    publish: (s) => published.push(s)
  })
  return { updates, published, pending }
}

const available = (version: string): UpdaterCheckResult => ({ isUpdateAvailable: true, updateInfo: { version } })
const none: UpdaterCheckResult = { isUpdateAvailable: false, updateInfo: { version: "0.2.1" } }

describe("update checks", () => {
  it("never asks the updater when the build has no feed", async () => {
    const { updates, pending } = harness(false)
    assert.deepEqual(await updates.check(), { kind: "unsupported" })
    assert.equal(pending.length, 0)
  })

  it("reports an inactive updater (null result) as unsupported", async () => {
    const { updates, pending } = harness()
    const outcome = updates.check()
    pending[0]!.resolve(null)
    assert.deepEqual(await outcome, { kind: "unsupported" })
  })

  it("reports the running version when nothing newer exists", async () => {
    const { updates, pending } = harness()
    const outcome = updates.check()
    updates.onNotAvailable()
    pending[0]!.resolve(none)
    assert.deepEqual(await outcome, { kind: "current", version: "0.2.1" })
    assert.deepEqual(updates.state(), { phase: "idle" })
  })

  it("joins a check already running instead of starting another", async () => {
    const { updates, pending } = harness()
    const first = updates.check()
    const second = updates.check()
    assert.equal(pending.length, 1)
    assert.equal(first, second)
    pending[0]!.resolve(none)
    await first
    // Once it settles, the next press is a new check.
    void updates.check()
    assert.equal(pending.length, 2)
  })

  it("reports a found update as downloading, with the state the banner reads", async () => {
    const { updates, pending, published } = harness()
    const outcome = updates.check()
    updates.onAvailable("0.2.2") // electron-updater emits this before the check resolves
    pending[0]!.resolve(available("0.2.2"))
    assert.deepEqual(await outcome, { kind: "downloading", version: "0.2.2" })
    assert.deepEqual(published.at(-1), { phase: "downloading", version: "0.2.2" })
  })

  it("does not check again while a download is running", async () => {
    const { updates, pending } = harness()
    updates.onAvailable("0.2.2")
    assert.deepEqual(await updates.check(), { kind: "downloading", version: "0.2.2" })
    assert.equal(pending.length, 0)
  })

  it("does not check again, or lose the state, once an update is ready", async () => {
    const { updates, pending } = harness()
    updates.onAvailable("0.2.2")
    updates.onDownloaded("0.2.2")
    assert.deepEqual(await updates.check(), { kind: "ready", version: "0.2.2" })
    assert.deepEqual(await updates.check(), { kind: "ready", version: "0.2.2" })
    assert.equal(pending.length, 0)
    assert.deepEqual(updates.state(), { phase: "ready", version: "0.2.2" })
  })

  it("reports a check that resolves after the download already finished as ready", async () => {
    const { updates, pending } = harness()
    const outcome = updates.check()
    updates.onAvailable("0.2.2")
    updates.onDownloaded("0.2.2") // a build cached from an earlier run
    pending[0]!.resolve(available("0.2.2"))
    assert.deepEqual(await outcome, { kind: "ready", version: "0.2.2" })
  })

  it("reports a failed check, and lets the next press try again", async () => {
    const { updates, pending } = harness()
    const outcome = updates.check()
    updates.onError("net::ERR_INTERNET_DISCONNECTED")
    pending[0]!.reject(new Error("net::ERR_INTERNET_DISCONNECTED"))
    assert.deepEqual(await outcome, { kind: "error", message: "net::ERR_INTERNET_DISCONNECTED" })
    assert.equal(updates.state().phase, "error")

    const retry = updates.check()
    assert.equal(pending.length, 2)
    updates.onNotAvailable() // the feed answered, so the old error is cleared
    pending[1]!.resolve(none)
    assert.deepEqual(await retry, { kind: "current", version: "0.2.1" })
    assert.deepEqual(updates.state(), { phase: "idle" })
  })

  it("keeps a downloaded update ready through a later error or no-update event", () => {
    const { updates } = harness()
    updates.onDownloaded("0.2.2")
    updates.onError("feed unreachable")
    updates.onNotAvailable()
    assert.deepEqual(updates.state(), { phase: "ready", version: "0.2.2" })
  })

  it("lets a failed download be retried", async () => {
    const { updates, pending } = harness()
    updates.onAvailable("0.2.2")
    updates.onError("download interrupted")
    void updates.check()
    assert.equal(pending.length, 1)
  })
})
