import { createRequire } from "node:module"

/**
 * The REAL generated Prisma client without the native engine (WASM query compiler + pg driver adapter), for sandboxes
 * where binaries.prisma.sh is unreachable. LOCAL throwaway databases only. CI uses the normal client instead.
 */
export function adapterPrismaFromEnv(): unknown | null {
  const dir = process.env.REAL_JOB_PRISMA_CLIENT
  if (!dir) return null
  const url = process.env.REAL_JOB_DATABASE_URL ?? ""
  if (!/(\?|&)host=\/|@localhost[:/]|@127\.0\.0\.1[:/]/.test(url)) throw new Error("REAL_JOB_DATABASE_URL must be a LOCAL throwaway database")
  const req = createRequire(`${process.env.REAL_JOB_NODE_MODULES}/`)
  const { PrismaClient } = req(dir) as { PrismaClient: new (o: unknown) => unknown }
  const { PrismaPg } = req("@prisma/adapter-pg") as { PrismaPg: new (o: unknown) => unknown }
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) })
}
