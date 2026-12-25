/** What `mogobase generate` writes. Apart, so that the CLI need not load the models' code to know them. */
export const TARGETS = ["swift", "kotlin", "streams"] as const
export type Target = (typeof TARGETS)[number]
