import { equalBytes, fromBase64, randomBytes, toBase64 } from '../crypto'
import { limits } from '../limits'

const encoder = new TextEncoder()

async function derive(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  rounds: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds },
    key,
    256,
  )
  return new Uint8Array(bits)
}

/** `pbkdf2$100000$<salt base64>$<hash base64>`, PBKDF2-HMAC-SHA256. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(limits.pbkdf2SaltBytes)
  const hash = await derive(password, salt, limits.pbkdf2Rounds)
  return `pbkdf2$${limits.pbkdf2Rounds}$${toBase64(salt)}$${toBase64(hash)}`
}

export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const [scheme, rounds, salt, hash] = stored.split('$')
  if (scheme !== 'pbkdf2' || !rounds || !salt || !hash) return false
  const expected = fromBase64(hash)
  const actual = await derive(password, fromBase64(salt), Number(rounds))
  return equalBytes(actual, expected)
}

/** Hashed against when the email is unknown, so an unknown email takes as long as a wrong password. */
const dummyHash = `pbkdf2$${limits.pbkdf2Rounds}$${toBase64(new Uint8Array(limits.pbkdf2SaltBytes))}$${toBase64(new Uint8Array(32))}`

export async function burnPasswordCheck(password: string): Promise<void> {
  await verifyPassword(password, dummyHash)
}
