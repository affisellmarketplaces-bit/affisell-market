import fs from "node:fs"
import path from "node:path"

import { describe, expect, it } from "vitest"

const src = fs.readFileSync(path.join(process.cwd(), "components/AgentChat.tsx"), "utf8")

describe("agent photo search sends a compressed copy, once per photo (client side)", () => {
  it("compresses the picked photo (≤ 768 px) instead of uploading the original file", () => {
    expect(src).toMatch(/compressImageFileToDataUrl\(file\)/)
    expect(src).not.toMatch(/formData\.append\("image", imageFile\)/)
    expect(src).toMatch(/body: JSON\.stringify\(\{ image \}\)/)
  })

  it("goes through the shared per-photo dedupe, with a client timeout and a readable outcome", () => {
    expect(src).toMatch(/dedupedVisionCall<[^>]+>\("agent-vision", key/)
    expect(src).toMatch(/VISION_CLIENT_TIMEOUT_MS/)
    expect(src).toMatch(/interpretAiResponse\(res\.status, body, res\.headers\.get\("retry-after"\)\)/)
    expect(src).toMatch(/res\.json\(\)\.catch\(\(\) => null\)/)
    expect(src).not.toMatch(/localStorage|sessionStorage/)
  })

  it("the header camera search uses the same dedupe and quota messages", () => {
    const cam = fs.readFileSync(path.join(process.cwd(), "components/marketplace/PhotoSearchButton.tsx"), "utf8")
    expect(cam).toMatch(/dedupedVisionCall<[^>]+>\("search-by-photo", key/)
    expect(cam).toMatch(/t\("rateLimited", \{ seconds: outcome\.retryAfterSec \}\)/)
  })

  it("the vision route still accepts the JSON payload the client now sends", () => {
    const route = fs.readFileSync(path.join(process.cwd(), "app/api/agent/vision/route.ts"), "utf8")
    expect(route).toMatch(/body\.image/)
    expect(route).toMatch(/data:image\//)
  })
})
