import path from "path"
import { config } from "dotenv"

/** `.env.local` and `.env` of the folder the command runs in. The first one wins, as in Next.js, and the environment over both. */
export const loadEnv = () => config({ path: [".env.local", ".env"].map((file) => path.join(process.cwd(), file)), quiet: true })
