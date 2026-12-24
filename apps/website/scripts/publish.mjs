// Release a finished build: upload it to the releases repo, then point the site
// at it.
//
// This is the second half of releasing. `pnpm package` produces artifacts and
// deliberately refuses to upload them (`--publish never`); this is the step that
// makes a candidate into a release. The split is the point — building a release
// candidate should never publish one.
//
// WHY A SEPARATE REPO. The updater reads its feed from the assets of a GitHub
// release. westopp/matisa is private, and a private repo's assets need a token
// on every download — the only place that token could live is inside the app,
// where it is not a token but a published credential. So releases go to a
// public, code-free repo instead, and the source stays private.
//
// WHAT IT DOES NOT DO: rename anything. electron-builder's filenames already
// carry the version (Matisa-0.1.2-arm64-mac.zip), and latest-mac.yml references
// the zip BY NAME with a sha512 beside it. GitHub serves assets under the exact
// filename they were uploaded with, so a rename here is an update that asks for
// a name that is not there — it stops working silently, and the only symptom is
// nobody updating.
//
// DRAFT FIRST, ONE FILE AT A TIME, PUBLISH LAST. This used to be a single
// `gh release create <tag> <every file>`. gh sends those files in parallel, and
// two ~110MB uploads at once on an ordinary uplink time out; when any one of
// them fails gh deletes the whole release, files that were already up included
// (0.2.1 failed this way twice). So now:
//
//   1. create an empty DRAFT — invisible to installed apps, which only read the
//      latest PUBLISHED release;
//   2. upload each file on its own, retrying only that file, and check it on
//      GitHub against the local build by size and SHA-256;
//   3. publish only when every file checks out.
//
// A draft is never deleted by this script, so a run that gives up leaves its
// verified files in place and the next run resumes from them. The order also
// means latest-mac.yml can never be live without the zip it names.
//
// RETENTION IS GITHUB'S NOW. Every release stays until someone deletes it, and
// old releases cost nothing, so the three-version pruning this script used to do
// is gone rather than reimplemented against the API. What that pruning bought —
// a tester on a broken build having something to fall back to — a release page
// gives for free, and better.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const websiteDir = join(dirname(fileURLToPath(import.meta.url)), "..")
const repo = join(websiteDir, "..", "..")
const release = join(repo, "apps", "shell", "release")
const indexPath = join(websiteDir, "site", "index.html")

/** Where releases go. Must match RELEASES_OWNER/RELEASES_REPO in
 *  apps/shell/scripts/package.mjs — that is what is baked into every shipped
 *  bundle as the address to check, and this is where the thing it checks for is
 *  put. They disagree and the update simply never arrives. */
const RELEASES_REPO = "westopp/matisa-releases"

const RERUN = "pnpm --filter @matisa/website publish-build"

/** Tries per file. A dropped connection is the common failure and it is
 *  usually gone a minute later; four tries with doubling waits covers that
 *  without hammering GitHub through a real outage. */
const ATTEMPTS = 4
/** First wait between tries, doubled after each. Overridable only so the tests
 *  need not sleep. */
const RETRY_DELAY_MS = Number(process.env.MATISA_PUBLISH_RETRY_DELAY_MS ?? 10_000)
/** One try of one file. A 110MB upload takes about a minute on the uplink that
 *  failed; a try that is still going after this long has hung, not slowed. */
const UPLOAD_TIMEOUT_MS = 30 * 60_000

const fail = (message) => {
  console.error(`\npublish: ${message}\n`)
  process.exit(1)
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)}MB`
const elapsed = (ms) => {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Run a command to completion and hand back what it said. Never throws: a
 *  failed upload is an ordinary outcome here, and the caller decides what a
 *  non-zero exit means. */
const run = (command, args, { timeoutMs } = {}) =>
  new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    let timedOut = false
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] })
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true
            child.kill("SIGTERM")
          }, timeoutMs)
    const settle = (code, extra = "") => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr: (timedOut ? `timed out after ${elapsed(timeoutMs)}\n` : "") + stderr + extra })
    }
    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    child.on("error", (error) => settle(-1, error.message))
    child.on("close", (code) => settle(timedOut ? -1 : code))
  })

/** The last line of whatever a command complained about — gh's own error is
 *  always last, under any progress noise. */
const lastLine = (text) => text.trim().split("\n").pop() ?? ""

const gh = async (args) => {
  const result = await run("gh", args)
  if (result.code !== 0) fail(`gh ${args.slice(0, 2).join(" ")} failed —\n  ${result.stderr.trim()}`)
  return result.stdout
}
const ghJson = async (args) => JSON.parse(await gh(args))

/** SHA-256 (what GitHub reports as an asset's digest) and SHA-512 (what
 *  latest-mac.yml carries) in one read. */
const hashes = (path) =>
  new Promise((resolve, reject) => {
    const sha256 = createHash("sha256")
    const sha512 = createHash("sha512")
    createReadStream(path)
      .on("data", (chunk) => {
        sha256.update(chunk)
        sha512.update(chunk)
      })
      .on("error", reject)
      .on("end", () => resolve({ sha256: `sha256:${sha256.digest("hex")}`, sha512: sha512.digest("base64") }))
  })

// ── 1. Find the build ────────────────────────────────────────────────────────
const feedPath = join(release, "latest-mac.yml")
if (!existsSync(feedPath)) {
  fail(
    "apps/shell/release/latest-mac.yml is missing.\n" +
      "  It is only written for a SIGNED build with real targets — an unsigned\n" +
      "  --dir build has neither. Rebuild with:\n\n" +
      "    APPLE_KEYCHAIN_PROFILE=matisa pnpm package"
  )
}

const feed = readFileSync(feedPath, "utf8")
const version = /^version:\s*(.+)$/m.exec(feed)?.[1]?.trim()
if (version === undefined) fail("could not read a version out of latest-mac.yml")

const tag = `v${version}`

// Every artifact for this version. The zip is the only one the updater strictly
// needs; the dmg is what a human downloads, and the blockmaps are what let a
// client fetch only the changed parts — unused on macOS today, uploaded anyway
// because they cost nothing and the feed names them.
const artifacts = readdirSync(release).filter(
  (f) => f.startsWith(`Matisa-${version}-`) && !f.endsWith(".yml")
)
if (artifacts.length === 0) fail(`latest-mac.yml names version ${version} but no Matisa-${version}-* files are beside it`)

const dmg = artifacts.find((f) => f.endsWith(".dmg"))
const zip = artifacts.find((f) => f.endsWith(".zip"))
if (zip === undefined) fail(`no .zip for ${version} — without it the updater has nothing to install`)
if (dmg === undefined) fail(`no .dmg for ${version} — without it the download button has nothing to offer`)

// Small files first: they go up in seconds, so a run that is going to fail on
// the network tends to show it on the big ones with the cheap ones already
// done. Order does not matter for safety — nothing is visible until step 5.
const files = await Promise.all(
  [...artifacts, "latest-mac.yml"]
    .map((name) => ({ name, path: join(release, name), size: statSync(join(release, name)).size }))
    .sort((a, b) => a.size - b.size)
    .map(async (f) => ({ ...f, ...(await hashes(f.path)) }))
)
const local = new Map(files.map((f) => [f.name, f]))

// The feed names the zip and its hash. If the file beside it is not the file it
// describes, every update fails its integrity check AFTER downloading 110MB.
if (!feed.includes(zip)) fail(`latest-mac.yml does not reference ${zip} — the release directory is inconsistent, rebuild`)
if (!feed.includes(local.get(zip).sha512)) {
  fail(`latest-mac.yml's sha512 is not the sha512 of ${zip} — the zip changed after the feed was written, rebuild`)
}

// ── 2. Check the page can be rewritten ───────────────────────────────────────
// Before anything is uploaded, not after: the page is rewritten only once the
// release is live, and a release that is live is one this script refuses to
// touch again — so a page that cannot be rewritten has to stop the run here,
// while stopping is still free.
const markers = /<!-- download:start -->[\s\S]*?<!-- download:end -->/
if (!markers.test(readFileSync(indexPath, "utf8"))) {
  fail("could not find the download:start / download:end markers in apps/website/site/index.html")
}

// ── 3. Refuse an app that is not notarized ───────────────────────────────────
// A signed but un-notarized build installs and updates fine, and then
// Gatekeeper blocks its first launch for everyone downloading the dmg. 0.2.0
// shipped like that. The check runs on the app inside the zip — the bytes that
// actually ship — and costs a few seconds of unzipping.
{
  const scratch = mkdtempSync(join(tmpdir(), "matisa-publish-"))
  let problem = null
  const unzip = await run("ditto", ["-x", "-k", join(release, zip), scratch])
  const app = unzip.code === 0 ? readdirSync(scratch).find((f) => f.endsWith(".app")) : undefined
  if (unzip.code !== 0) problem = `could not unpack ${zip}: ${lastLine(unzip.stderr)}`
  else if (app === undefined) problem = `${zip} has no .app inside`
  else {
    const stapler = await run("xcrun", ["stapler", "validate", join(scratch, app)])
    const spctl = await run("spctl", ["-a", "-t", "exec", "-vv", join(scratch, app)])
    const assessment = `${spctl.stdout}\n${spctl.stderr}`
    if (stapler.code !== 0) problem = `no notarization ticket is stapled to ${app} (stapler: ${lastLine(stapler.stderr + stapler.stdout)})`
    else if (spctl.code !== 0 || !assessment.includes("source=Notarized Developer ID")) {
      problem = `Gatekeeper does not accept ${app} as notarized (spctl: ${lastLine(assessment)})`
    }
  }
  rmSync(scratch, { recursive: true, force: true })
  if (problem !== null) {
    fail(
      `${problem}.\n` +
        "  Nothing was uploaded. Rebuild with notarization credentials:\n\n" +
        "    APPLE_KEYCHAIN_PROFILE=matisa pnpm package"
    )
  }
}

// ── 4. Check the destination ─────────────────────────────────────────────────
// A private releases repo is the failure this whole arrangement exists to avoid,
// and it is invisible from the outside: the release page looks right to you,
// signed in, and every installed copy gets a 404 with no token to offer. Cheaper
// to ask now than to find out from a fleet that stopped updating.
const view = await ghJson(["repo", "view", RELEASES_REPO, "--json", "visibility,isPrivate"])
if (view.isPrivate === true) {
  fail(
    `${RELEASES_REPO} is PRIVATE. Its release assets need a token to download, and the app has none —\n` +
      `  every update would 404. Make it public:\n\n    gh repo edit ${RELEASES_REPO} --visibility public`
  )
}

// Re-releasing a version is not a thing that can be done quietly: installed
// copies compare version strings, so a v0.1.2 that is not the v0.1.2 they
// already have is a build that never reaches them, or reaches them and fails its
// hash. Bump the version instead. Asked two ways: the tag endpoint sees only
// published releases, the list sees drafts too.
const refusePublished = () =>
  fail(`${tag} is already published in ${RELEASES_REPO}. Bump the version in apps/shell/package.json and rebuild.`)
if ((await run("gh", ["api", `repos/${RELEASES_REPO}/releases/tags/${tag}`])).code === 0) refusePublished()

/** This version's releases. A draft has its tag_name set from creation even
 *  though the git tag only appears on publish. Drafts are the newest releases,
 *  so the first page holds them. */
const releasesForTag = async () =>
  (await ghJson(["api", `repos/${RELEASES_REPO}/releases?per_page=100`])).filter((r) => r.tag_name === tag)

const found = await releasesForTag()
if (found.some((r) => !r.draft)) refusePublished()
if (found.length > 1) {
  fail(
    `${RELEASES_REPO} has ${found.length} drafts for ${tag}; expected at most one. Delete the extras on\n` +
      `  https://github.com/${RELEASES_REPO}/releases and run this again.`
  )
}

let draft = found[0]
if (draft === undefined) {
  console.log(`creating draft ${tag} in ${RELEASES_REPO}`)
  await gh([
    "release",
    "create",
    tag,
    "--draft",
    "--repo",
    RELEASES_REPO,
    "--title",
    `Matisa ${version}`,
    "--notes",
    `Matisa ${version} for macOS (Apple silicon).\n\nInstalled copies update themselves — this page is for first installs.`
  ])
  draft = (await releasesForTag())[0]
  if (draft === undefined) fail(`created a draft for ${tag} but cannot find it in ${RELEASES_REPO}`)
} else {
  console.log(`resuming draft ${tag} in ${RELEASES_REPO} (${draft.assets.length} file(s) already on it)`)
}

// Anything on the draft that is not part of this build would go live with it.
// Filenames carry the version, so this means a hand edit or a stray, not a
// previous attempt — not something to delete on a guess.
const strays = draft.assets.filter((a) => !local.has(a.name))
if (strays.length > 0) {
  fail(
    `draft ${tag} has files that are not in this build:\n` +
      strays.map((a) => `    ${a.name}`).join("\n") +
      "\n\n  Remove them, then run this again:\n\n" +
      strays.map((a) => `    gh release delete-asset ${tag} ${a.name} --repo ${RELEASES_REPO} --yes`).join("\n")
  )
}

// ── 5. Upload, one file at a time ────────────────────────────────────────────
/** What GitHub holds under this name, judged against the local file. A failed
 *  upload can leave an asset behind in state "starter" with the right name and
 *  a partial size, so the name alone proves nothing. */
const judge = (asset, file) => {
  if (asset === undefined) return "missing"
  if (asset.state !== "uploaded") return `incomplete (state ${asset.state})`
  if (asset.size !== file.size) return `wrong size (${asset.size} bytes, local ${file.size})`
  if (asset.digest == null) return "no digest from GitHub to check against"
  if (asset.digest !== file.sha256) return "wrong hash"
  return "ok"
}

const fetchDraft = async () => ghJson(["api", `repos/${RELEASES_REPO}/releases/${draft.id}`])
const assetsByName = (r) => new Map(r.assets.map((a) => [a.name, a]))

let remote = assetsByName(draft)
for (const file of files) {
  const before = judge(remote.get(file.name), file)
  if (before === "ok") {
    console.log(`  ✓ ${file.name} already up and verified`)
    continue
  }
  if (before !== "missing") console.log(`  ! ${file.name} on the draft is ${before} — replacing it`)

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    console.log(`  ↑ ${file.name} (${mb(file.size)}) try ${attempt}/${ATTEMPTS}`)
    const started = Date.now()
    // gh prints no progress when it is not on a terminal, so say something
    // while a big file is in flight rather than go quiet for minutes.
    const ticker = setInterval(() => console.log(`    … still uploading ${file.name} (${elapsed(Date.now() - started)})`), 30_000)
    const upload = await run("gh", ["release", "upload", tag, file.path, "--repo", RELEASES_REPO, "--clobber"], {
      timeoutMs: UPLOAD_TIMEOUT_MS
    })
    clearInterval(ticker)

    // Checked on GitHub even when gh says it worked, and even when gh says it
    // failed: an upload can land and the response still get lost.
    remote = assetsByName(await fetchDraft())
    const after = judge(remote.get(file.name), file)
    if (after === "ok") {
      console.log(`  ✓ ${file.name} up and verified (${elapsed(Date.now() - started)})`)
      break
    }
    const why = upload.code !== 0 ? lastLine(upload.stderr) : `upload finished but the file on GitHub is ${after}`
    console.log(`  ✗ ${file.name} try ${attempt} failed: ${why}`)
    if (attempt < ATTEMPTS) {
      const wait = RETRY_DELAY_MS * 2 ** (attempt - 1)
      console.log(`    retrying in ${elapsed(wait)}`)
      await sleep(wait)
    }
  }
}

// ── 6. Verify the whole draft, then publish ──────────────────────────────────
remote = assetsByName(await fetchDraft())
const status = files.map((f) => ({ name: f.name, verdict: judge(remote.get(f.name), f) }))
const bad = status.filter((s) => s.verdict !== "ok")
if (bad.length > 0) {
  fail(
    `${tag} was NOT published. Installed apps still see the previous release.\n\n` +
      status.map((s) => `    ${s.verdict === "ok" ? "✓" : "✗"} ${s.name}${s.verdict === "ok" ? "" : ` — ${s.verdict}`}`).join("\n") +
      `\n\n  The draft keeps every verified file. Run this again to upload only the rest:\n\n    ${RERUN}\n\n` +
      `  To give up on this build instead: gh release delete ${tag} --repo ${RELEASES_REPO} --yes`
  )
}

console.log(`\nall ${files.length} files verified — publishing ${tag}`)
const edit = await run("gh", ["release", "edit", tag, "--repo", RELEASES_REPO, "--draft=false", "--latest"])
const latest = await run("gh", ["api", `repos/${RELEASES_REPO}/releases/latest`])
const latestTag = latest.code === 0 ? JSON.parse(latest.stdout).tag_name : undefined
if (latestTag !== tag) {
  fail(
    `publishing ${tag} did not take: the latest release is ${latestTag ?? "unknown"}.\n` +
      (edit.code !== 0 ? `  gh said: ${lastLine(edit.stderr)}\n` : "") +
      `  Every file is up and verified on the draft. Publish it by hand:\n\n` +
      `    gh release edit ${tag} --repo ${RELEASES_REPO} --draft=false --latest\n\n` +
      `  The download page was not rewritten, and a rerun will refuse a published ${tag}. Once it is\n` +
      `  live, point the download:start block in apps/website/site/index.html at\n` +
      `    https://github.com/${RELEASES_REPO}/releases/download/${tag}/${dmg}`
  )
}

// ── 7. Point the page at it ──────────────────────────────────────────────────
// Only now, with the release live: a page pointing at a draft is a download
// button that 404s for everyone but you.
//
// The Apple mark, inline so the button needs no second request. It lives here
// as well as in index.html because this script REWRITES that element — a glyph
// added to the page by hand would survive exactly until the next publish.
const APPLE_MARK =
  '<svg class="apple" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z"/></svg>'

// The full asset URL, not a `/releases/latest` alias. The alias would save this
// rewrite and cost the guarantee it exists for: a versioned href is a name a
// cache cannot hand someone yesterday's build under.
const assetUrl = `https://github.com/${RELEASES_REPO}/releases/download/${tag}/${dmg}`
const block =
  `<!-- download:start -->\n` +
  `      <a class="download" href="${assetUrl}">${APPLE_MARK}<span>Download for macOS</span></a>\n` +
  `      <p class="meta">Version ${version} · ${(local.get(dmg).size / 1024 / 1024).toFixed(0)}MB</p>\n` +
  `      <!-- download:end -->`
writeFileSync(indexPath, readFileSync(indexPath, "utf8").replace(markers, block))

console.log(`\npublished ${tag} → https://github.com/${RELEASES_REPO}/releases/tag/${tag}`)

// The site is a static page with an off-site download link, deployed by Dokploy
// from the repo — so the page is live only once this file is committed and
// pushed. 0.2.0's page change sat uncommitted and the site kept offering 0.1.0.
// Not done here: committing is the releaser's call, on whatever branch they are.
console.log(
  `\nthe download page is rewritten but NOT live. Commit and push it — Dokploy redeploys from the repo:\n\n` +
    `    git -C ${repo} add apps/website/site/index.html\n` +
    `    git -C ${repo} commit -m "website: ${tag} on the page"\n` +
    `    git -C ${repo} push\n`
)
