// A software authenticator for tests, after pups-core's test/authenticator.ts: ES256 keys, attestation `none`, user
// presence and verification always set. It answers the options of registrationOptions() and authenticationOptions()
// like a browser's navigator.credentials.
import { createHash } from 'crypto';

const enc = new TextEncoder();
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const fromB64url = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));
const sha256 = (s: string | Uint8Array) => new Uint8Array(createHash('sha256').update(s).digest());
// --- Minimal CBOR encoder: integers, byte and text strings, maps ---------------------------------------------

function head(major: number, n: number): number[] {
  if (n < 24) return [major << 5 | n]
  if (n < 256) return [major << 5 | 24, n]
  if (n < 65536) return [major << 5 | 25, n >> 8, n & 255]
  return [major << 5 | 26, n >>> 24, n >> 16 & 255, n >> 8 & 255, n & 255]
}

interface CborMap extends Map<Cbor, Cbor> {}
interface CborRecord { [key: string]: Cbor }
type Cbor = number | string | Uint8Array | CborMap | CborRecord

function cbor(v: Cbor): number[] {
  if (typeof v == 'number') return v < 0 ? head(1, -1 - v) : head(0, v)
  if (typeof v == 'string') {
    const b = enc.encode(v)
    return [...head(3, b.length), ...b]
  }
  if (v instanceof Uint8Array) return [...head(2, v.length), ...v]
  const entries = v instanceof Map ? [...v] : Object.entries(v)
  return [...head(5, entries.length), ...entries.flatMap(([k, x]) => [...cbor(k), ...cbor(x)])]
}

const concat = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap(p => [...p]))
const u32 = (n: number) => [n >>> 24, n >> 16 & 255, n >> 8 & 255, n & 255]

/** An ECDSA signature from WebCrypto (r || s) in the DER form WebAuthn uses. */
function der(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0
    while (i < b.length - 1 && !b[i]) i++
    const x = b.slice(i)
    const v = x[0]! & 0x80 ? [0, ...x] : [...x]
    return [2, v.length, ...v]
  }
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))]
  return Uint8Array.from([0x30, body.length, ...body])
}

export class Authenticator {
  private keys?: CryptoKeyPair
  readonly credentialId = crypto.getRandomValues(new Uint8Array(16))
  counter = 0

  constructor(readonly origin: string) {}

  private clientData(type: string, challenge: string, origin: string) {
    return enc.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  }

  /** The response to creation options, as JSON. */
  async create(options: any, origin = this.origin): Promise<string> {
    this.keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
    const jwk = await crypto.subtle.exportKey('jwk', this.keys.publicKey) as JsonWebKey
    const cose = new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, fromB64url(jwk.x!)], [-3, fromB64url(jwk.y!)]])
    const authData = concat(sha256(options.rp.id), [0x45], u32(this.counter), new Uint8Array(16),
      [this.credentialId.length >> 8, this.credentialId.length & 255], this.credentialId, cbor(cose))
    const attestationObject = Uint8Array.from(cbor({ fmt: 'none', attStmt: {}, authData }))
    const id = b64url(this.credentialId)
    return JSON.stringify({
      id, rawId: id, type: 'public-key', clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(this.clientData('webauthn.create', options.challenge, origin)),
        attestationObject: b64url(attestationObject), transports: ['internal'],
      },
    })
  }

  /** The response to request options, as JSON. */
  async get(options: any, rpId: string, origin = this.origin): Promise<string> {
    const authData = concat(sha256(rpId), [0x05], u32(++this.counter))
    const clientData = this.clientData('webauthn.get', options.challenge, origin)
    const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.keys!.privateKey,
      concat(authData, sha256(clientData))))
    const id = b64url(this.credentialId)
    return JSON.stringify({
      id, rawId: id, type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64url(clientData), authenticatorData: b64url(authData), signature: b64url(der(raw)) },
    })
  }
}
