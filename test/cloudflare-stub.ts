// The Worker's modules import `cloudflare:workers`, which only exists inside Cloudflare's runtime. Importing this
// first stands in for it, so that the code can be run against fakes. One stand-in for all the test files: whichever
// imports the Durable Object first decides what it extends.
import { mock } from 'bun:test'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}))
