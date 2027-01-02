import { afterEach, beforeEach, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { databasePath } from "../src/database-path"

const saved = {
  db: process.env.OPENCODE_DB,
  channelDb: process.env.OPENCODE_DISABLE_CHANNEL_DB,
}
let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "openwork-database-path-"))
  delete process.env.OPENCODE_DB
  process.env.OPENCODE_DISABLE_CHANNEL_DB = "1"
})

afterEach(() => {
  if (saved.db === undefined) delete process.env.OPENCODE_DB
  else process.env.OPENCODE_DB = saved.db
  if (saved.channelDb === undefined) delete process.env.OPENCODE_DISABLE_CHANNEL_DB
  else process.env.OPENCODE_DISABLE_CHANNEL_DB = saved.channelDb
  fs.rmSync(root, { recursive: true, force: true })
})

test("resolves the openwork database name by default", () => {
  expect(databasePath(root)).toBe(path.join(root, "openwork.db"))
})

test("renames a legacy opencode database when the new one is absent", () => {
  const legacy = path.join(root, "opencode.db")
  fs.writeFileSync(legacy, "legacy")
  expect(databasePath(root)).toBe(path.join(root, "openwork.db"))
  expect(fs.readFileSync(path.join(root, "openwork.db"), "utf8")).toBe("legacy")
  expect(fs.existsSync(legacy)).toBe(false)
})

test("keeps an existing openwork database and leaves the legacy one untouched", () => {
  const legacy = path.join(root, "opencode.db")
  fs.writeFileSync(legacy, "legacy")
  fs.writeFileSync(path.join(root, "openwork.db"), "current")
  expect(databasePath(root)).toBe(path.join(root, "openwork.db"))
  expect(fs.readFileSync(path.join(root, "openwork.db"), "utf8")).toBe("current")
  expect(fs.existsSync(legacy)).toBe(true)
})

test("OPENCODE_DB wins and does not migrate", () => {
  process.env.OPENCODE_DB = "custom.db"
  fs.writeFileSync(path.join(root, "opencode.db"), "legacy")
  expect(databasePath(root)).toBe(path.resolve(root, "custom.db"))
  expect(fs.existsSync(path.join(root, "opencode.db"))).toBe(true)
  expect(fs.existsSync(path.join(root, "openwork.db"))).toBe(false)
})