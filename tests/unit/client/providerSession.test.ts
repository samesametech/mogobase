// In development, a provider whose live queries share the tab socket (`sharedSocket`, opt-in) and that was given no
// `session` warns once: nothing else reconnects that socket on a logout. An app on 4.1 defaults sees nothing new.
import { describe, expect, it } from "vitest"
import { missingSessionWarning } from "@/client/provider"

describe("missingSessionWarning", () => {
  it("warns when live queries share the tab socket and no session prop was given", () => {
    expect(missingSessionWarning({ online: true, sharedSocket: true, hasSession: false })).toMatch(/session/)
  })

  it("is silent by default (a socket per live query), in sync mode as in 4.1, with a session prop, or offline", () => {
    expect(missingSessionWarning({ online: true, hasSession: false })).toBeUndefined()
    expect(missingSessionWarning({ online: true, sharedSocket: false, hasSession: false })).toBeUndefined()
    expect(missingSessionWarning({ online: true, sync: true, hasSession: false })).toBeUndefined()
    expect(missingSessionWarning({ online: true, sync: true, sharedSocket: true, hasSession: false })).toBeUndefined() // no live-query socket
    expect(missingSessionWarning({ online: true, sharedSocket: true, hasSession: true })).toBeUndefined()
    expect(missingSessionWarning({ online: false, sharedSocket: true, hasSession: false })).toBeUndefined()
  })
})
