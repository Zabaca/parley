// Claude Code does not always keep a focus ring on its element: in a panel a button drawn ahead of it moves it to the
// one before, and above the prompt the button that takes the place of one gone gets it, a next reply's Send among
// them. Enter would press what the person did not choose. So the box, and the strip, are drawn first, and what the
// ring was left on is kept by key and put back.
import type { CoreEngineInterface as Api, RenderNode } from 'claude-code'
import { run } from './state'

/** The keys of what a drawing's ring stops on, in its order. */
export function stops(node: RenderNode | undefined, out: string[] = []): string[] {
  if (!node || typeof node === 'string') return out
  if (node.type === 'Button' || node.type === 'Input') out.push(node.props.key)
  if ('children' in node) for (const child of node.children ?? []) stops(child, out)
  return out
}

/** Where the ring goes when what it was on is no longer drawn: the first of these, none of which does any harm. */
const HARMLESS = ['keep:', 'box:', 'to:', 'strip-chat']

/** The ring is on this element now, or on one of the engine's own stops. */
export function ringMoved(site: string, key: string | undefined): void {
  run.ring.set(site, key ?? null)
}

/**
 * Called with each drawing of a site. Where what the ring stops on has changed, it is put back on the element it was
 * on. A panel's box takes the ring by itself (`first`), with no move of anyone's to hear of.
 */
export function holdRing($: Api, site: string, drawing: RenderNode, first: boolean): void {
  const keys = stops(drawing)
  const drawn = keys.join('\n')
  if (run.drawn.get(site) === drawn) return
  run.drawn.set(site, drawn)
  const on = run.ring.get(site)
  if (on === null || (on === undefined && !first)) return
  const key =
    on && keys.includes(on) ? on : HARMLESS.map(start => keys.find(k => k.startsWith(start))).find(k => k !== undefined)
  if (key === undefined) return
  run.ring.set(site, key)
  // Once the drawing is there. Refused, and no matter, where the site does not hold the keys.
  $.clock.after(1, async () => {
    try {
      await $.ui.focus({ requestId: site, key })
    } catch {}
  })
}

/** A panel opened or closed: its ring starts over. */
export function forgetRing(site: string): void {
  run.ring.delete(site)
  run.drawn.delete(site)
}
