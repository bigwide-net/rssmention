// Cloudflare Access in front of the dashboard, as in Masthead's access.ts: Access signs every request it lets through
// with a JWT in `Cf-Access-Jwt-Assertion`. The dashboard checks it against the team's public keys, its issuer and the
// `aud` of the Access application; members with the email sign in with it (lib/dashboard-store.ts). A request that reaches rssmention without
// passing Access has no valid JWT, so the header alone proves nothing.
import { AccessConfig } from './config';

export const ACCESS_HEADER = 'cf-access-jwt-assertion';

// Keys are cached for an hour; an unknown key id fetches them again, at most once a minute.
const KEYS_TTL = 3600_000;
const REFETCH_AFTER = 60_000;
// Clock skew allowed for `exp` and `nbf`, in seconds.
const LEEWAY = 60;

interface Jwk extends JsonWebKey { kid?: string }

export const accessDeps = {
    fetch: (url: string) => fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }),
};

const keyCache = new Map<string, { keys: Map<string, CryptoKey>, at: number }>();

async function fetchKeys(a: AccessConfig): Promise<Map<string, CryptoKey>> {
    const res = await accessDeps.fetch(a.certsUrl);
    if (!res.ok) throw new Error(`The Access keys could not be loaded (HTTP ${res.status})`);
    const body = await res.json() as { keys?: Jwk[] };
    const keys = new Map<string, CryptoKey>();
    for (const jwk of body.keys ?? []) {
        if (jwk.kty != 'RSA' || !jwk.kid) continue;
        try {
            keys.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
        } catch { /* a key this runtime can't use */ }
    }
    keyCache.set(a.certsUrl, { keys, at: Date.now() });
    return keys;
}

async function keyFor(a: AccessConfig, kid: string): Promise<CryptoKey | undefined> {
    const cached = keyCache.get(a.certsUrl);
    const age = cached ? Date.now() - cached.at : Infinity;
    const key = age < KEYS_TTL ? cached!.keys.get(kid) : undefined;
    if (key || age < REFETCH_AFTER) return key;
    return (await fetchKeys(a)).get(kid);
}

// For tests: forgets the cached keys.
export const clearAccessKeys = () => keyCache.clear();

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

// The email an Access JWT was issued for, lower-cased, or undefined if the token isn't valid for this application.
export async function verifyAccessJwt(token: string, a: AccessConfig, now = Date.now() / 1000): Promise<string | undefined> {
    const parts = token.split('.');
    if (parts.length != 3 || token.length > 16_384) return undefined;
    let header: { alg?: string, kid?: string }, payload: Record<string, unknown>;
    try {
        header = decode(parts[0]);
        payload = decode(parts[1]);
    } catch {
        return undefined;
    }
    if (header.alg != 'RS256' || typeof header.kid != 'string') return undefined;
    const key = await keyFor(a, header.kid).catch(e => console.error(e));
    if (!key) return undefined;
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, Buffer.from(parts[2], 'base64url'), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!valid) return undefined;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (payload.iss != a.issuer || !aud.includes(a.aud)) return undefined;
    if (typeof payload.exp != 'number' || payload.exp + LEEWAY < now) return undefined;
    if (typeof payload.nbf == 'number' && payload.nbf - LEEWAY > now) return undefined;
    // Service tokens have no email: they are for machines, not people.
    return typeof payload.email == 'string' ? payload.email.toLowerCase() : undefined;
}

const EMAIL = /^[^\s@<>"]{1,64}@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

export const isEmail = (s: string) => s.length <= 254 && EMAIL.test(s);

// The email of a request that passed Access, if Access is configured.
export async function accessEmail(headers: Record<string, string | string[] | undefined>, a: AccessConfig | undefined): Promise<string | undefined> {
    const token = headers[ACCESS_HEADER];
    if (!a || typeof token != 'string') return undefined;
    const email = await verifyAccessJwt(token, a);
    return email && isEmail(email) ? email : undefined;
}
