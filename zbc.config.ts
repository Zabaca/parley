import { defineConfig } from '@parley/infra'

// One environment: the relay at parley.zabaca.com (packages/infra/environments/production/parley.ts).
export default defineConfig({
  project: 'parley',
  environments: ['production'],
})
