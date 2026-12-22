// The mod's own AES-256-GCM against WebCrypto's, which a mod does not have but Bun does.
import { describe, expect, test } from 'bun:test'
import { gcmOpen, gcmSeal } from '../plugin/hooks/gcm'

const random = (length: number) => crypto.getRandomValues(new Uint8Array(length))
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const unhex = (text: string) => new Uint8Array(Buffer.from(text, 'hex'))

async function platform(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plain: Uint8Array) {
  const imported = await crypto.subtle.importKey('raw', key as BufferSource, 'AES-GCM', false, ['encrypt'])
  return new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
      imported,
      plain as BufferSource,
    ),
  )
}

describe('gcm', () => {
  // Test case 14 of the GCM submission to NIST: a zero key, a zero nonce and one zero block.
  test('matches the published vector', () => {
    const sealed = gcmSeal(new Uint8Array(32), new Uint8Array(12), new Uint8Array(0), new Uint8Array(16))
    expect(hex(sealed)).toBe('cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919')
  })

  test('seals what WebCrypto seals, at every length around the block edges and well past them', async () => {
    const lengths = [...Array.from({ length: 70 }, (_, i) => i), 255, 256, 257, 4095, 4096, 4097, 36_000]
    for (const length of lengths) {
      const [key, nonce, aad, plain] = [random(32), random(12), random(length % 53), random(length)]
      const sealed = gcmSeal(key, nonce, aad, plain)
      expect(hex(sealed)).toBe(hex(await platform(key, nonce, aad, plain)))
      expect(hex(gcmOpen(key, nonce, aad, sealed)!)).toBe(hex(plain))
    }
  }, 60_000)

  test('opens what WebCrypto sealed', async () => {
    for (let i = 0; i < 200; i++) {
      const [key, nonce, aad, plain] = [random(32), random(12), random(i % 40), random((i * 37) % 300)]
      expect(hex(gcmOpen(key, nonce, aad, await platform(key, nonce, aad, plain))!)).toBe(hex(plain))
    }
  })

  test('opens nothing that was touched', () => {
    const [key, nonce, aad, plain] = [random(32), random(12), random(20), random(40)]
    const sealed = gcmSeal(key, nonce, aad, plain)
    const flipped = (bytes: Uint8Array, i: number) => bytes.map((b, j) => (j === i ? b ^ 1 : b))
    for (let i = 0; i < sealed.length; i++) expect(gcmOpen(key, nonce, aad, flipped(sealed, i))).toBeNull()
    expect(gcmOpen(flipped(key, 3), nonce, aad, sealed)).toBeNull()
    expect(gcmOpen(key, flipped(nonce, 0), aad, sealed)).toBeNull()
    expect(gcmOpen(key, nonce, flipped(aad, 19), sealed)).toBeNull()
    expect(gcmOpen(key, nonce, aad, sealed.subarray(0, 15))).toBeNull()
    expect(gcmOpen(key, nonce, aad, sealed.subarray(0, sealed.length - 1))).toBeNull()
  })

  test('refuses a key or nonce of another size', () => {
    expect(() => gcmSeal(random(16), random(12), random(0), random(1))).toThrow()
    expect(() => gcmSeal(random(32), unhex('00'), random(0), random(1))).toThrow()
  })
})
