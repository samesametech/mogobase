// Run under tsx by the CLI, since a consumer's ./mogobase/*.ts are what registers the models.
import fs from "fs"
import path from "path"
import { loadEnv } from "../server/loadEnv"
import { pathToFileURL } from "url"
import { generate } from "../native/generate"
import type { Target } from "../native/targets"

const [target, out, packageName] = process.argv.slice(2)
const dir = path.resolve("mogobase")
loadEnv()
try {
  if (!fs.existsSync(dir)) throw new Error(`No ./mogobase/ folder in ${process.cwd()}: run this in your server's project`)
  for (const file of fs.readdirSync(dir)) {
    if (!/(?<!\.d)\.(ts|js)$/.test(file)) continue
    await import(pathToFileURL(path.join(dir, file)).href).catch((err) => {
      console.error(err) // the app's own error: its stack says where
      throw new Error(`mogobase/${file} did not load`)
    })
  }
  generate(target as Target, { out: path.resolve(out), packageName: packageName || undefined })
  process.exit(0) // a handler file may have opened something
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
}
