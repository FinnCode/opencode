import fs from "node:fs"
import path from "node:path"
import { OPENCODE_CHANNEL } from "./version"

export function databasePath(data: string) {
  const explicit = process.env.OPENCODE_DB
  const filename =
    explicit ??
    (["latest", "dev", "beta", "next", "prod"].includes(OPENCODE_CHANNEL) ||
    process.env.OPENCODE_DISABLE_CHANNEL_DB === "1" ||
    process.env.OPENCODE_DISABLE_CHANNEL_DB === "true"
      ? "openwork.db"
      : `openwork-${OPENCODE_CHANNEL.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
  if (filename === ":memory:") return filename
  const target = path.resolve(data, filename)
  if (!explicit) migrate(data, filename, target)
  return target
}

function migrate(data: string, filename: string, target: string) {
  if (fs.existsSync(target)) return
  const legacy = path.resolve(data, filename.replace(/^openwork/, "opencode"))
  if (!fs.existsSync(legacy)) return
  try {
    fs.renameSync(legacy, target)
  } catch {
    try {
      fs.copyFileSync(legacy, target)
    } catch {
      // Leave the legacy database in place when it cannot be migrated.
    }
  }
}
