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

  it("reuses the result for the same photo in the same visit (bounded, memory only)", () => {
    expect(src).toMatch(/visionResultCache\.get\(key\)/)
    expect(src).toMatch(/visionResultCache\.size > 8/)
    expect(src).not.toMatch(/localStorage|sessionStorage/)
  })

  it("the vision route still accepts the JSON payload the client now sends", () => {
    const route = fs.readFileSync(path.join(process.cwd(), "app/api/agent/vision/route.ts"), "utf8")
    expect(route).toMatch(/body\.image/)
    expect(route).toMatch(/data:image\//)
  })
})
