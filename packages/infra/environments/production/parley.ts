import { cloudflareModule } from '../../modules/cloudflare'

/**
 * The Parley relay (relay/, wrangler.jsonc): the Worker `parley-relay` with one SQLite-backed Durable Object per
 * channel, on its own custom domain parley.zabaca.com. An apply creates the Worker, the Durable Object class and the
 * domain's DNS record and certificate, and pushes two Worker secrets (secrets.yaml).
 *
 * PARLEY_CREATE_KEY is what `/parley create` asks for: without it nobody can make a channel, so a stranger cannot
 * run up the bill. Joining needs only an invite.
 *
 * PARLEY_ID_KEY marks the channel ids the relay makes, so that the Worker turns a made-up id away before it reaches
 * a Durable Object. Without it the relay refuses everything. Changing it closes every channel there is, for good.
 *
 * `zbc destroy` deletes the Worker and with it every channel and every undelivered message.
 *
 * Deploy: bunx @zabaca/zbc apply production, with CLOUDFLARE_API_TOKEN in the environment (it is in no file here).
 */
export default cloudflareModule.instance({
  name: 'parley',
  config: {
    workdir: '.',
    accountId: '99a19e584439be0568f33aad0477372b',
    workerSecrets: ['PARLEY_CREATE_KEY', 'PARLEY_ID_KEY'],
  },
})
