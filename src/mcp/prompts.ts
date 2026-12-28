import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

const SETUP_PROMPT = `I want to add mogobase to this Next.js app.

First: if this app has no database of its own and only shows data that another mogobase app owns, it is a relay: read \`mogobase://guide/remote\`, and follow its "relay" side with the scripts and the provider (\`session\` included) of step 3. Do not run \`mogobase_install\` there (it scaffolds an app with a database, over this app's own \`server.ts\`), and leave out what \`mogobase_check_setup\` finds missing of handlers, routes and MONGO_* variables.

Otherwise, follow this workflow:

1. Call the \`mogobase_check_setup\` tool to see what's already wired up and what's missing.
2. Read the \`mogobase://guide/overview\` and \`mogobase://guide/setup\` resources so you know the full setup flow.
3. For any missing pieces reported by \`mogobase_check_setup\`:
   - If \`server.ts\`, \`api/handlers/route.ts\`, hooks, or \`./mogobase/\` are missing, propose running the \`mogobase_install\` tool and ask me before running it.
   - Add or update \`package.json\` scripts (\`dev\`: \`tsx server.ts\`, \`start\`: \`NODE_ENV=production tsx server.ts\`).
   - Add missing env vars (\`MONGO_URI\`, \`MONGO_DB\`) to \`.env.local\` (ask me for values if you don't know them).
   - Create or edit a client component that renders \`<MogobaseProvider>\` and mount it in \`app/layout.tsx\`. If the app has logins, pass \`session\` (the signed-in user's id, \`null\` when signed out, \`undefined\` while the auth state loads; \`mogobase://guide/provider\`, "Signing in and out").
4. If I ask for a handler or model, read the matching guide (\`mogobase://guide/handlers\`, \`mogobase://guide/models\`) before writing code.
5. Before setting any mogobase option (attachMogobaseWebSocket's, defineModel's, the sync engine's), read \`mogobase://guide/configuration\`: it lists every default and how to choose values for this project's shape — propose the few that should differ, with the reason.
6. If the app also shows data that another mogobase app owns (it polls that app's HTTP API, for example), read \`mogobase://guide/remote\`: it can pass those live queries on to that app.
7. If I ask for a Swift or Kotlin app, read \`mogobase://guide/native\`.
8. Always import handler code from \`"mogobase/runtime"\` — never \`"mogobase/server"\`.

Start by calling \`mogobase_check_setup\`.`

const UPGRADE_PROMPT = `I want to upgrade mogobase in this app to the version now installed (or to the latest release).

Follow this workflow:

1. Read the \`mogobase://guide/upgrading\` resource to the end before changing anything. Per release it lists every breaking change, each with a search to find it in this app, the fix, and how to check it, and, for a minor release, optional adoption steps.
2. Check the installed version (\`node -p "require('mogobase/package.json').version"\`) and the MongoDB server version (4.0.0 and later need 4.2 or newer). Follow every section between the app's old version and the installed one.
3. Do NOT run \`mogobase_install\` or \`npx mogobase install\` to refresh templates: it overwrites hooks, routes and server.ts that this app may have customised. Apply the guide's edits by hand.
4. For each change in the guide, run its "Find" search. When nothing matches, note that the change does not apply. When something matches, apply its "Fix" and show me the diff. Where the fix changes stored data (4.5.0's B3), count the rows it would change, name the database, and ask me before you run it.
5. Do not apply optional adoption steps (for example 4.2.0's one socket per tab and \`session\`, 4.3.0's remote live queries, or 4.5.0's native apps) unasked: propose the ones that fit this app, with the reason.
6. Read \`mogobase://guide/configuration\` and propose the options whose defaults do not fit this app, with the reason for each. Do not change them without asking me.
7. Run the type check and the tests, start the server, and read the log for the warnings the guide lists.
8. Report back:
   - which changes applied, and what you changed for each;
   - which did not apply;
   - any warnings left in the log;
   - the optional steps and the options you propose.`

export function registerPrompts(server: McpServer) {
  server.registerPrompt(
    "upgrade-mogobase",
    {
      title: "Upgrade mogobase in this project",
      description:
        "Walks the assistant through an upgrade: read the upgrading guide, find and fix each breaking change in the app, check the log, propose the optional adoption steps and options.",
    },
    () => ({
      messages: [
        {
          role: "user",
          content: { type: "text", text: UPGRADE_PROMPT },
        },
      ],
    })
  )
  server.registerPrompt(
    "setup-mogobase",
    {
      title: "Set up mogobase in this Next.js project",
      description:
        "Seeds the assistant with the correct mogobase onboarding workflow: check setup, read guides, propose changes, ask before installing.",
    },
    () => ({
      messages: [
        {
          role: "user",
          content: { type: "text", text: SETUP_PROMPT },
        },
      ],
    })
  )
}
