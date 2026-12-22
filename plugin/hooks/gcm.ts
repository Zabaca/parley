// AES-256-GCM for the mod, whose `crypto.subtle` offers only `digest`, and which must read and write messages even
// where Bun is missing. The cipher is @noble/ciphers, vendored (../vendor/noble-ciphers/VENDORED.md). The output is
// what WebCrypto's AES-GCM gives for the same key, 96-bit nonce and data, and test/gcm.test.ts holds it to that.
import { gcm } from '../vendor/noble-ciphers/aes.ts'

// The library also takes 128 and 192-bit keys and other nonce lengths; Parley uses one of each.
function cipher(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array) {
  if (key.length !== 32 || nonce.length !== 12) throw new Error('AES-256-GCM takes a 32-byte key and a 12-byte nonce')
  return gcm(key, nonce, aad)
}

/** Ciphertext followed by the 16-byte tag. A nonce must never be used twice with one key. */
export function gcmSeal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plain: Uint8Array): Uint8Array {
  return cipher(key, nonce, aad).encrypt(plain)
}

/** The plain bytes, or null when anything is not as it was sealed. */
export function gcmOpen(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Uint8Array | null {
  const opener = cipher(key, nonce, aad)
  try {
    return opener.decrypt(sealed)
  } catch {
    return null
  }
}
