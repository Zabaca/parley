// The call page: one file with its own style and script, served as it is but for a number that is new each time and
// lets exactly those two run. Nothing on it comes from anywhere else, and the policy says so. What a link holds is in
// its fragment, which a browser does not send, so nothing here ever sees it.
import html from './call.html' with { type: 'text' }
import { randomId } from './util'

export function callPage(request: Request): Response {
  const url = new URL(request.url)
  const nonce = randomId(16)
  // Named beside 'self', which some browsers do not take to cover a WebSocket.
  const socket = `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}`
  const policy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    `connect-src 'self' ${socket}`,
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
  return new Response((html as unknown as string).replaceAll('__NONCE__', nonce), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': policy,
      'referrer-policy': 'no-referrer',
      // no-transform: a proxy that adds a script of its own to a page is told not to.
      'cache-control': 'no-store, no-transform',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin',
      'permissions-policy': 'camera=(self), microphone=(self), display-capture=(self)',
    },
  })
}
