// `mogobase generate <swift|kotlin|streams>`: copies a native client into an app, as `mogobase install` does the hooks.
import fs from "fs"
import path from "path"
import { resolveMogobaseRoot, type Logger } from "@/dev/install"
import { kotlinModels, packagePath } from "./kotlin"
import { nativeModels } from "./models"
import { streamsYaml } from "./streams"
import { swiftModels } from "./swift"
import type { Target } from "./targets"

export function generate(target: Target, options: { out: string; packageName?: string; logger?: Logger }): string[] {
  const { out, packageName = "mogobase", logger = console.log } = options
  if (!/^[a-z_]\w*(\.[a-z_]\w*)*$/i.test(packageName)) throw new Error(`Not a Kotlin package name: ${packageName}`)
  const template = (file: string) => fs.readFileSync(path.join(resolveMogobaseRoot(), "src/native/templates", file), "utf8")
  const kotlin = (file: string) => template(file).replace("package mogobase", `package ${packagePath(packageName)}`)
  const models = nativeModels(logger)
  const files: Record<Target, () => Record<string, string>> = {
    swift: () => ({ "Mogobase.swift": template("Mogobase.swift"), "Hooks.swift": template("Hooks.swift"), "Models.swift": swiftModels(models) }),
    kotlin: () => ({ "Mogobase.kt": kotlin("Mogobase.kt"), "Hooks.kt": kotlin("Hooks.kt"), "Models.kt": kotlinModels(models, packageName) }),
    streams: () => ({ "sync-config.yaml": streamsYaml(models) }),
  }
  fs.mkdirSync(out, { recursive: true })
  const had = new Set(fs.readdirSync(out))
  return Object.entries(files[target]()).flatMap(([file, content]) => {
    const dest = path.join(out, file)
    // An app without Compose or SwiftUI deletes its hooks: they do not come back.
    if (!had.has(file) && file.startsWith("Hooks.") && had.has(file.replace("Hooks", "Mogobase"))) {
      logger(`  skip    ${file}: deleted from here before`)
      return []
    }
    fs.writeFileSync(dest, content)
    logger(`  write   ${path.relative(process.cwd(), dest)}`)
    return dest
  })
}
