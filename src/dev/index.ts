#!/usr/bin/env node
import { spawn } from "child_process"
import { createRequire } from "module"
import { fileURLToPath } from "url"
import makeCli from "make-cli"
import { readPackageVersion } from "../mcp/version.js"
import { TARGETS } from "../native/targets.js"
import { install } from "./install.js"

const version = readPackageVersion()

const COMMANDS: Record<string, (target: string | undefined, options: { out?: string; package?: string }) => unknown> = {
  dev() {
    const child = spawn("npx tsx watch", ["./node_modules/mogobase/lib/dev/start.js"], {
      shell: true,
      stdio: "inherit",
    })
    child.on("exit", (code) => process.exit(code))
  },
  async install() {
    try {
      await install()
    } catch (err) {
      console.error(err instanceof Error ? err.message : err)
      process.exit(1)
    }
  },
  generate(target, options) {
    if (!TARGETS.some((known) => known === target) || !options.out) {
      console.error(`Usage: mogobase generate <${TARGETS.join("|")}> --out <folder> [--package <name>]`)
      process.exit(1)
    }
    const script = fileURLToPath(new URL("./generate.js", import.meta.url))
    // Its command, not `--import`: that loads no .ts file before Node 20.6.
    const tsx = createRequire(import.meta.url).resolve("tsx/cli")
    const child = spawn(process.execPath, [tsx, script, target!, options.out, options.package ?? ""], { stdio: "inherit" })
    child.on("exit", (code) => process.exit(code ?? 1))
  },
  mcp: () => import("../mcp/start.js"),
}

makeCli({
  version,
  name: "mogobase",
  usage: `<${Object.keys(COMMANDS).join("|")}>, or generate <${TARGETS.join("|")}> --out <folder>`,
  arguments: "[command] [target]",
  options: [
    { name: "--out <folder>", description: "generate: where the files go" },
    { name: "--package <name>", description: "generate kotlin: the files' package" },
  ],
  action: async (command = "dev", target: string | undefined, options: { out?: string; package?: string }) => {
    if (!Object.hasOwn(COMMANDS, command)) {
      console.error(`Unknown command: ${command}`)
      process.exit(1)
    }
    await COMMANDS[command](target, options)
  },
})
