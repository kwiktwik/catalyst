/** Hashes, random values, HMAC, and AES-256-GCM for channel credentials, all through WebCrypto. */

const encoder = new TextEncoder()

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length))
}

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

/** Reads base64url without padding. Throws on any other character. */
export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return fromBase64(value.replaceAll('-', '+').replaceAll('_', '/'))
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  )
}

/** SHA-256 of a UTF-8 string, as lower-case hex. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return toHex(new Uint8Array(digest))
}

/** Compares two byte arrays in time that does not depend on where they differ. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

/** HMAC-SHA256 of a UTF-8 message. */
export async function hmacSha256(
  secret: Uint8Array<ArrayBuffer>,
  message: string,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    secret,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(message),
  )
  return new Uint8Array(signature)
}

/** HMAC-SHA256 of a UTF-8 message with a UTF-8 secret, as lower-case hex. */
export async function hmacSha256Hex(
  secret: string,
  message: string,
): Promise<string> {
  return toHex(await hmacSha256(encoder.encode(secret), message))
}

/** What each key derived from `ENCRYPTION_KEY` is for. One purpose, one key. */
const channelConfigInfo = 'catalyst:channel-config:v1'
const unsubscribeInfo = 'catalyst-unsubscribe'
const callbackTokenInfo = 'catalyst:callback-token:v1'

/**
 * A key derived from `ENCRYPTION_KEY` (32 bytes, base64) with HKDF-SHA256.
 * The `info` string keeps keys for different purposes apart.
 */
async function deriveKey(
  encryptionKey: string,
  info: string,
  algorithm: SubtleCryptoImportKeyAlgorithm,
  usages: ('encrypt' | 'decrypt' | 'sign')[],
) {
  const raw = fromBase64(encryptionKey)
  if (raw.length !== 32) {
    throw new Error('ENCRYPTION_KEY must be 32 bytes, base64.')
  }
  const master = await crypto.subtle.importKey('raw', raw, 'HKDF', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0),
      info: encoder.encode(info),
    },
    master,
    algorithm,
    false,
    usages,
  )
}

function deriveAesKey(encryptionKey: string, info: string) {
  return deriveKey(encryptionKey, info, { name: 'AES-GCM', length: 256 }, [
    'encrypt',
    'decrypt',
  ])
}

/** HMAC-SHA256 of `payload`, base64url, with the key derived for `info`. */
async function sign(
  encryptionKey: string,
  info: string,
  payload: string,
): Promise<string> {
  const key = await deriveKey(
    encryptionKey,
    info,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    ['sign'],
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(payload),
  )
  return toBase64Url(new Uint8Array(signature))
}

/** The signature of an unsubscribe token's payload, with the key only unsubscribe links use. */
export function signUnsubscribe(
  encryptionKey: string,
  payload: string,
): Promise<string> {
  return sign(encryptionKey, unsubscribeInfo, payload)
}

/**
 * The token a provider repeats when it checks a channel's callback URL. It is
 * derived from the channel id, so nothing is stored.
 */
export function callbackToken(
  encryptionKey: string,
  channelId: string,
): Promise<string> {
  return sign(encryptionKey, callbackTokenInfo, channelId)
}

const ivBytes = 12
const sealedPrefix = 'v1'

/**
 * Encrypts a UTF-8 string with AES-256-GCM and a fresh 12-byte IV. The result
 * is `v1.<iv base64>.<ciphertext base64>`, so the IV is stored next to the
 * ciphertext. `aad` (for a channel: its id) must be the same to decrypt, so a
 * value copied to another row does not open.
 */
export async function encryptString(
  encryptionKey: string,
  plaintext: string,
  aad: string,
): Promise<string> {
  const key = await deriveAesKey(encryptionKey, channelConfigInfo)
  const iv = randomBytes(ivBytes)
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(plaintext),
  )
  return [
    sealedPrefix,
    toBase64(iv),
    toBase64(new Uint8Array(ciphertext)),
  ].join('.')
}

/** Opens a value made by `encryptString`. Throws when the key, the `aad` or the value is wrong. */
export async function decryptString(
  encryptionKey: string,
  sealed: string,
  aad: string,
): Promise<string> {
  const [prefix, iv, ciphertext] = sealed.split('.')
  if (prefix !== sealedPrefix || !iv || !ciphertext) {
    throw new Error('The encrypted value is not in the v1 format.')
  }
  const key = await deriveAesKey(encryptionKey, channelConfigInfo)
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: fromBase64(iv),
      additionalData: encoder.encode(aad),
    },
    key,
    fromBase64(ciphertext),
  )
  return new TextDecoder().decode(plaintext)
}
