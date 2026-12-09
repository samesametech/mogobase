import { MongoMemoryReplSet } from "mongodb-memory-server"

let replSet: MongoMemoryReplSet | undefined

export async function setup() {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    // The oldest MongoDB the suite stands for; MONGOMS_VERSION runs it on another (mongodb-memory-server 12 defaults to 8.x).
    binary: { downloadDir: ".mongodb-binaries", version: process.env.MONGOMS_VERSION ?? "6.0.14" },
  })
  process.env.MONGO_TEST_URI = replSet.getUri()
}

export async function teardown() {
  await replSet?.stop()
}
