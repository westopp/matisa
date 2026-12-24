import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"

// publish.mjs run for real, end to end, against stand-ins for gh, ditto, xcrun
// and spctl. The fakes sit first on a PATH that leaves out wherever the real gh
// lives, so nothing here can reach GitHub. The fake gh keeps the "releases
// repo" in a JSON file and logs every call, which is what the tests read.

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "publish.mjs")
const VERSION = "9.9.9"
const TAG = `v${VERSION}`
const ZIP = `Matisa-${VERSION}-arm64-mac.zip`
const DMG = `Matisa-${VERSION}-arm64.dmg`
const ALL = [`${ZIP}.blockmap`, `${DMG}.blockmap`, "latest-mac.yml", ZIP, DMG]

interface Asset { id: number; name: string; size: number; state: string; digest: string | null }
interface Release { id: number; tag_name: string; name: string; draft: boolean; assets: Asset[] }
interface State {
  releases: Release[]
  latest: string | null
  calls: string[][]
  /** Upload failures to inject, per file name: a count, or -1 for every try. */
  failures: Record<string, number>
  /** Uploads that land with the wrong digest, same shape as failures. */
  corrupt: Record<string, number>
  /** `gh release edit` errors and changes nothing. */
  editFails?: boolean
}

const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto")
const file = process.env.FAKE_GH_STATE
const state = JSON.parse(fs.readFileSync(file, "utf8"))
const args = process.argv.slice(2)
state.calls.push(args)
const save = () => fs.writeFileSync(file, JSON.stringify(state, null, 2))
const out = (v) => { save(); process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); process.exit(0) }
const die = (msg) => { save(); process.stderr.write(msg + "\\n"); process.exit(1) }
const take = (table, name) => {
  const n = table[name]
  if (n === undefined || n === 0) return false
  if (n > 0) table[name] = n - 1
  return true
}
const byTag = (tag) => state.releases.find((r) => r.tag_name === tag)
const [a, b] = args
if (a === "repo" && b === "view") out({ visibility: "PUBLIC", isPrivate: false })
if (a === "api") {
  const m = /^repos\\/[^/]+\\/[^/]+\\/releases(.*)$/.exec(b)
  const rest = m[1]
  if (rest.startsWith("?")) out(state.releases)
  if (rest === "/latest") { const r = byTag(state.latest); r ? out(r) : die("HTTP 404: Not Found") }
  const t = /^\\/tags\\/(.+)$/.exec(rest)
  if (t) { const r = state.releases.find((r) => r.tag_name === t[1] && !r.draft); r ? out(r) : die("HTTP 404: Not Found") }
  const id = /^\\/(\\d+)$/.exec(rest)
  if (id) out(state.releases.find((r) => r.id === Number(id[1])))
  die("fake gh: unknown api path " + b)
}
if (a === "release" && b === "create") {
  state.releases.unshift({ id: 1000 + state.releases.length, tag_name: args[2], name: "Matisa", draft: args.includes("--draft"), assets: [] })
  out("https://github.com/fake/releases/tag/untagged-1\\n")
}
if (a === "release" && b === "upload") {
  const r = byTag(args[2])
  if (!r) die("release not found")
  const name = path.basename(args[3])
  const bytes = fs.readFileSync(args[3])
  r.assets = r.assets.filter((x) => x.name !== name)
  if (take(state.failures, name)) {
    // What a dropped upload really leaves: an asset under the right name, half there.
    r.assets.push({ id: Date.now(), name, size: Math.floor(bytes.length / 2), state: "starter", digest: null })
    die("Post \\"https://uploads.github.com/...\\": read: connection reset by peer")
  }
  const digest = take(state.corrupt, name) ? "sha256:" + "0".repeat(64) : "sha256:" + crypto.createHash("sha256").update(bytes).digest("hex")
  r.assets.push({ id: Date.now(), name, size: bytes.length, state: "uploaded", digest })
  out("")
}
if (a === "release" && b === "edit") {
  if (state.editFails) die("HTTP 502: Bad Gateway")
  const r = byTag(args[2])
  if (args.includes("--draft=false")) r.draft = false
  if (args.includes("--latest")) state.latest = r.tag_name
  out(r.tag_name + "\\n")
}
die("fake gh: unhandled " + args.join(" "))
`

const FAKE_DITTO = `#!/bin/sh
mkdir -p "$4/Matisa.app"
`
const FAKE_XCRUN = `#!/bin/sh
[ "$FAKE_NOTARIZED" = "0" ] && { echo "Matisa.app does not have a ticket stapled to it." >&2; exit 65; }
echo "The validate action worked!"
`
const FAKE_SPCTL = `#!/bin/sh
if [ "$FAKE_NOTARIZED" = "0" ]; then echo "$5: rejected" >&2; echo "source=Unnotarized Developer ID" >&2; exit 3; fi
echo "$5: accepted" >&2; echo "source=Notarized Developer ID" >&2
`

const PAGE_BEFORE = `<main>
      <!-- download:start -->
      <a class="download" href="https://example.invalid/old.dmg"><span>Download for macOS</span></a>
      <p class="meta">Version 0.0.1 · 1MB</p>
      <!-- download:end -->
</main>
`

const sha256 = (data: Buffer | string) => `sha256:${createHash("sha256").update(data).digest("hex")}`

let roots: string[] = []
afterEach(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
  roots = []
})

/** A repo-shaped temp dir holding a copy of publish.mjs, a fake build, a page
 *  and the fake tools. Files are small but distinct, so sizes and hashes are
 *  real checks. */
const setup = (initial: Partial<State> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "publish-test-"))
  roots.push(root)
  const scripts = join(root, "apps", "website", "scripts")
  const site = join(root, "apps", "website", "site")
  const release = join(root, "apps", "shell", "release")
  const bin = join(root, "fakebin")
  for (const d of [scripts, site, release, bin]) mkdirSync(d, { recursive: true })
  copyFileSync(script, join(scripts, "publish.mjs"))
  writeFileSync(join(site, "index.html"), PAGE_BEFORE)

  const contents: Record<string, Buffer> = {
    [ZIP]: Buffer.from("zip ".repeat(4000)),
    [DMG]: Buffer.from("dmg ".repeat(5000)),
    [`${ZIP}.blockmap`]: Buffer.from("zip blockmap"),
    [`${DMG}.blockmap`]: Buffer.from("dmg blockmap, longer")
  }
  for (const [name, data] of Object.entries(contents)) writeFileSync(join(release, name), data)
  const zipSha512 = createHash("sha512").update(contents[ZIP]!).digest("base64")
  const feed = `version: ${VERSION}\nfiles:\n  - url: ${ZIP}\n    sha512: ${zipSha512}\npath: ${ZIP}\nsha512: ${zipSha512}\n`
  writeFileSync(join(release, "latest-mac.yml"), feed)
  // An older build beside it, as in the real release directory: must be ignored.
  writeFileSync(join(release, "Matisa-9.9.8-arm64-mac.zip"), "old")

  for (const [name, body] of [["gh", FAKE_GH], ["ditto", FAKE_DITTO], ["xcrun", FAKE_XCRUN], ["spctl", FAKE_SPCTL]] as const) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }

  const statePath = join(root, "gh-state.json")
  const state: State = { releases: [], latest: null, calls: [], failures: {}, corrupt: {}, ...initial }
  writeFileSync(statePath, JSON.stringify(state))

  const local = (name: string) => readFileSync(join(release, name))
  const verified = (name: string, id = 1): Asset => ({ id, name, size: local(name).length, state: "uploaded", digest: sha256(local(name)) })

  const publish = (env: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [join(scripts, "publish.mjs")], {
      encoding: "utf8",
      env: {
        HOME: root,
        // No /opt/homebrew/bin or /usr/local/bin: the real gh is unreachable.
        PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
        FAKE_GH_STATE: statePath,
        MATISA_PUBLISH_RETRY_DELAY_MS: "0",
        ...env
      }
    })
    return { code: result.status, output: `${result.stdout}\n${result.stderr}` }
  }
  const read = (): State => JSON.parse(readFileSync(statePath, "utf8"))
  const page = () => readFileSync(join(site, "index.html"), "utf8")
  return { publish, read, page, verified }
}

const uploadsOf = (s: State, name?: string) =>
  s.calls.filter((c) => c[0] === "release" && c[1] === "upload" && (name === undefined || c[3]!.endsWith(`/${name}`)))
const mutations = (s: State) => s.calls.filter((c) => c[0] === "release")
const assetNames = (r: Release) => r.assets.map((a) => a.name).sort()

describe("publish-build", () => {
  it("creates a draft, uploads each file once, publishes last, then rewrites the page", () => {
    const t = setup()
    const { code, output } = t.publish()
    assert.equal(code, 0, output)
    const s = t.read()

    const calls = mutations(s)
    assert.deepEqual(calls[0]!.slice(0, 4), ["release", "create", TAG, "--draft"])
    assert.equal(uploadsOf(s).length, 5)
    assert.equal(calls.at(-1)![1], "edit", "publishing is the last thing done to the release")
    assert.equal(calls.length, 7)
    // One file per gh call: the parallel multi-file upload was the bug.
    for (const c of uploadsOf(s)) assert.equal(c.filter((x) => x.includes("/apps/shell/release/")).length, 1)

    const r = s.releases[0]!
    assert.equal(r.draft, false)
    assert.equal(s.latest, TAG)
    assert.deepEqual(assetNames(r), [...ALL].sort())

    assert.match(t.page(), new RegExp(`releases/download/${TAG}/${DMG}`))
    assert.match(t.page(), /Version 9\.9\.9/)
    assert.match(output, /git -C .* add apps\/website\/site\/index\.html/)
    assert.match(output, /commit -m "website: v9\.9\.9 on the page"/)
    assert.match(output, /git -C .* push/)
  })

  it("retries only the file that dropped, replacing its half-upload", () => {
    const t = setup({ failures: { [ZIP]: 1 } })
    const { code, output } = t.publish()
    assert.equal(code, 0, output)
    const s = t.read()
    assert.equal(uploadsOf(s, ZIP).length, 2)
    for (const other of ALL.filter((n) => n !== ZIP)) assert.equal(uploadsOf(s, other).length, 1, other)
    assert.match(output, /try 1 failed: .*connection reset/)
    assert.equal(s.releases[0]!.draft, false)
    assert.equal(s.releases[0]!.assets.find((a) => a.name === ZIP)!.state, "uploaded")
  })

  it("gives up after repeated failures without publishing, keeping the files already up", () => {
    const t = setup({ failures: { [DMG]: -1 } })
    const { code, output } = t.publish()
    assert.equal(code, 1)
    const s = t.read()
    assert.equal(uploadsOf(s, DMG).length, 4)
    assert.ok(!s.calls.some((c) => c[1] === "edit" || c[1] === "delete"), "never publishes or deletes")
    const r = s.releases[0]!
    assert.equal(r.draft, true)
    assert.equal(s.latest, null)
    for (const name of ALL.filter((n) => n !== DMG)) assert.equal(r.assets.find((a) => a.name === name)?.state, "uploaded", name)
    assert.equal(t.page(), PAGE_BEFORE, "page untouched")

    assert.match(output, /v9\.9\.9 was NOT published/)
    assert.match(output, new RegExp(`✗ ${DMG.replace(/\./g, "\\.")} — incomplete`))
    assert.match(output, new RegExp(`✓ ${ZIP.replace(/\./g, "\\.")}\\n`))
    assert.match(output, /pnpm --filter @matisa\/website publish-build/)
  })

  it("resumes an existing draft, uploading only what is missing or incomplete", () => {
    const seed = setup()
    const draft: Release = {
      id: 77,
      tag_name: TAG,
      name: "Matisa 9.9.9",
      draft: true,
      assets: [
        seed.verified("latest-mac.yml"),
        seed.verified(ZIP),
        seed.verified(`${ZIP}.blockmap`),
        { id: 9, name: DMG, size: 10, state: "starter", digest: null }
      ]
    }
    // setup writes the same build every time, so the seed's hashes hold here.
    const t = setup({ releases: [draft] })
    const { code, output } = t.publish()
    assert.equal(code, 0, output)
    const s = t.read()
    assert.ok(!s.calls.some((c) => c[1] === "create"), "no second draft")
    assert.deepEqual(
      uploadsOf(s).map((c) => c[3]!.split("/").pop()).sort(),
      [`${DMG}.blockmap`, DMG].sort()
    )
    assert.match(output, /resuming draft v9\.9\.9/)
    assert.equal(s.releases[0]!.draft, false)
    assert.deepEqual(assetNames(s.releases[0]!), [...ALL].sort())
  })

  it("replaces a file whose hash on GitHub does not match, and refuses to publish while it never does", () => {
    // Once: the bad copy is detected after upload and the retry fixes it.
    const once = setup({ corrupt: { [ZIP]: 1 } })
    const first = once.publish()
    assert.equal(first.code, 0, first.output)
    assert.equal(uploadsOf(once.read(), ZIP).length, 2)
    assert.match(first.output, /file on GitHub is wrong hash/)

    // Always: never published, and the report names the file and why.
    const always = setup({ corrupt: { [ZIP]: -1 } })
    const second = always.publish()
    assert.equal(second.code, 1)
    const s = always.read()
    assert.equal(s.releases[0]!.draft, true)
    assert.equal(s.latest, null)
    assert.ok(!s.calls.some((c) => c[1] === "edit"))
    assert.match(second.output, new RegExp(`✗ ${ZIP.replace(/\./g, "\\.")} — wrong hash`))
    assert.equal(always.page(), PAGE_BEFORE)
  })

  it("re-uploads a matching-size file already on a draft when its hash differs", () => {
    const seed = setup()
    const wrong = { ...seed.verified(ZIP), digest: `sha256:${"f".repeat(64)}` }
    const t = setup({ releases: [{ id: 5, tag_name: TAG, name: "Matisa 9.9.9", draft: true, assets: [wrong] }] })
    const { code, output } = t.publish()
    assert.equal(code, 0, output)
    assert.match(output, /on the draft is wrong hash — replacing it/)
    assert.equal(uploadsOf(t.read(), ZIP).length, 1)
  })

  it("leaves the page alone and says how to finish when publishing the draft fails", () => {
    const t = setup({ editFails: true })
    const { code, output } = t.publish()
    assert.equal(code, 1)
    assert.equal(t.read().releases[0]!.draft, true)
    assert.equal(t.page(), PAGE_BEFORE)
    assert.match(output, /gh said: HTTP 502/)
    assert.match(output, /gh release edit v9\.9\.9 --repo westopp\/matisa-releases --draft=false --latest/)
  })

  it("refuses a version that is already published, touching nothing", () => {
    const seed = setup()
    const live: Release = { id: 3, tag_name: TAG, name: "Matisa 9.9.9", draft: false, assets: ALL.map((n, i) => seed.verified(n, i)) }
    const t = setup({ releases: [live], latest: TAG })
    const { code, output } = t.publish()
    assert.equal(code, 1)
    assert.match(output, /v9\.9\.9 is already published/)
    assert.deepEqual(mutations(t.read()), [])
    assert.equal(t.page(), PAGE_BEFORE)
  })

  it("refuses an app that is not notarized before talking to GitHub", () => {
    const t = setup()
    const { code, output } = t.publish({ FAKE_NOTARIZED: "0" })
    assert.equal(code, 1)
    assert.match(output, /no notarization ticket is stapled/)
    assert.match(output, /APPLE_KEYCHAIN_PROFILE=matisa pnpm package/)
    assert.deepEqual(t.read().calls, [])
  })

  it("refuses a draft carrying files that are not part of this build", () => {
    const stray: Asset = { id: 4, name: "notes.txt", size: 3, state: "uploaded", digest: sha256("abc") }
    const t = setup({ releases: [{ id: 8, tag_name: TAG, name: "Matisa 9.9.9", draft: true, assets: [stray] }] })
    const { code, output } = t.publish()
    assert.equal(code, 1)
    assert.match(output, /gh release delete-asset v9\.9\.9 notes\.txt/)
    assert.deepEqual(mutations(t.read()), [])
  })
})
