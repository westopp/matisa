import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { describeUpdateCheck } from "../lib/update-check.js"

describe("the toast a manual update check ends in", () => {
  it("says nothing for a build with no feed", () => {
    assert.equal(describeUpdateCheck({ kind: "unsupported" }), null)
  })

  it("names the version when it is the newest", () => {
    const n = describeUpdateCheck({ kind: "current", version: "0.2.1" })
    assert.equal(n?.tone, "success")
    assert.match(n?.description ?? "", /0\.2\.1/)
  })

  it("names the version being downloaded or waiting", () => {
    assert.match(describeUpdateCheck({ kind: "downloading", version: "0.2.2" })?.title ?? "", /0\.2\.2/)
    assert.match(describeUpdateCheck({ kind: "ready", version: "0.2.2" })?.title ?? "", /0\.2\.2/)
  })

  it("keeps only the first line of an updater error", () => {
    const n = describeUpdateCheck({ kind: "error", message: "HttpError: 404\nHeaders: {...}\nData: ..." })
    assert.equal(n?.tone, "error")
    assert.equal(n?.description, "HttpError: 404")
  })

  it("still says something for an empty error", () => {
    assert.ok((describeUpdateCheck({ kind: "error", message: "" })?.description ?? "").length > 0)
  })
})
