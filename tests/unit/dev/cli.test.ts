import { execFileSync } from "child_process"
import { readFileSync } from "fs"
import { expect, it } from "vitest"

it("says which version is installed", () => {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"))
  expect(execFileSync("node", ["--import", "tsx", "src/dev/index.ts", "--version"], { encoding: "utf8" }).trim()).toBe(version)
}, 20_000)
