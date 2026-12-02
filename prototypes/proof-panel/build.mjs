// Builds dist/index.html: the template with the stats core inlined (one self-contained page, no network).
// Usage: node prototypes/proof-panel/build.mjs
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const stats = readFileSync(join(here, "proof-stats.mjs"), "utf8").replace(/^export /gm, "")
const page = readFileSync(join(here, "template.html"), "utf8").replace("/*__STATS__*/", () => stats)
mkdirSync(join(here, "dist"), { recursive: true })
writeFileSync(join(here, "dist", "index.html"), page)
console.log("dist/index.html", page.length, "bytes")
