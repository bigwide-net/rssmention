// Checking identity tokens: short-lived JWTs (RFC 9068, RS256) that the issuer of a user's domain
// signs to prove to rssmention that the domain's owner acts, e.g. a moderator who reads the moderation
// queue or approves a submission. The issuer is found from the domain in `sub`: its host-meta.json has
// a link to the JWK Set with the keys, which also names the issuer that `iss` must equal. The issuer may
// be a PUPS server (PUPS) or anything else that the domain names there.
// The cheap checks come first, so that a bad token never makes the server fetch anything.
import { createPublicKey, KeyObject, verify } from 'crypto';
import { isIP } from 'net';
import { HttpError } from './exceptions';
import { FetchError, httpRequest } from './fetch';
import { log as rootLog } from './log';
import { time } from './server-common';

// The link in host-meta.json to the JWK Set of the domain's identity tokens, and the link's property with
// the issuer (Identity Tokens "Announcing the keys").
export const IDENTITY_KEYS_REL = 'https://bigwide.net/ns/identity-keys';
export const ISSUER_PROP = 'https://bigwide.net/ns/issuer';
// Seconds of clock skew allowed for exp and iat.
const SKEW = 60;
const MAX_ACTION_LIFETIME = 300;
const MAX_READ_LIFETIME = 86_400;
const FETCH_MAX_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;
// Cache lifetimes in ms: documents as their max-age says (default 5 minutes), at most an hour; failed
// discoveries for a minute; a JWK Set without the token's kid is fetched again at most every 5 minutes.
const DEFAULT_TTL = 5 * 60_000;
const MAX_TTL = 60 * 60_000;
const FAILURE_TTL = 60_000;
const JWKS_REFETCH = 5 * 60_000;
// Discoveries of hosts that aren't cached, per minute, so that nobody can make us flood a domain.
const MAX_DISCOVERIES_PER_MINUTE = 30;
const MAX_CACHE_ENTRIES = 10_000;

const log = rootLog.sub('identity');

export interface Identity {
    // The host of `sub`, e.g. tim.example.com: the domain that acts.
    host: string;
    clientId: string;
    // true for a read token (scope "read")
    read: boolean;
}

/**
 * A rejected token or request: 401 with `invalid_token` (or without error, if there was no token), or 403
 * with `insufficient_scope`. The response carries the Bearer challenge.
 */
export class IdentityError extends HttpError {
    constructor(statusCode: 401 | 403, message: string, error?: 'invalid_token' | 'insufficient_scope', realm?: string) {
        const params = [realm ? `realm="${realm.replace(/["\\]/g, '')}"` : '', error ? `error="${error}"` : 'identity="required"'].filter(Boolean).join(', ');
        super(statusCode == 401 ? 'InvalidAuth' : 'Forbidden', statusCode, message, undefined, { 'WWW-Authenticate': `Bearer ${params}` });
    }
}

const invalid = (message: string) => new IdentityError(401, message, 'invalid_token');

export interface FetchedJson {
    json: any;
    // ms the document may be cached, from Cache-Control max-age
    ttl?: number;
}

/** Fetches a JSON document: https only, 5 seconds, 64 KB, at most 3 redirects to https URLs, public addresses. */
async function fetchJson(start: string): Promise<FetchedJson> {
    let url = new URL(start);
    for (let redirects = 0; ; redirects++) {
        if (url.protocol != 'https:') throw new FetchError(`${url.href} is not an https URL`);
        const res = await httpRequest(url, { headers: { Accept: 'application/json' }, maxBytes: FETCH_MAX_BYTES, timeoutMs: FETCH_TIMEOUT_MS });
        if (res.location !== undefined) {
            if (redirects >= MAX_REDIRECTS) throw new FetchError('Too many redirects');
            url = new URL(res.location, url);
            continue;
        }
        if (res.status < 200 || res.status >= 300) throw new FetchError(`${url.href} returned HTTP ${res.status}`);
        const m = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i.exec(String(res.headers['cache-control'] ?? ''));
        return { json: JSON.parse(res.body), ...(m ? { ttl: Number(m[1]) * 1000 } : {}) };
    }
}

export const identityDeps = { fetchJson };

const cache = new Map<string, { value?: any, error?: string, expires: number }>();
let discoveries: number[] = [];
const jwksFetched = new Map<string, number>();
const seenJtis = new Map<string, number>();

export function clearIdentityCaches(): void {
    cache.clear();
    discoveries = [];
    jwksFetched.clear();
    seenJtis.clear();
}

function remember(key: string, entry: { value?: any, error?: string, expires: number }) {
    if (cache.size >= MAX_CACHE_ENTRIES) {
        const now = time.now().getTime();
        for (const [k, e] of cache)
            if (e.expires <= now) cache.delete(k);
        if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    }
    cache.set(key, entry);
}

// A cached document, fetched if needed. `fresh` ignores the cache.
async function cachedJson(url: string, fresh = false): Promise<any> {
    const now = time.now().getTime();
    const hit = cache.get(url);
    if (hit && hit.expires > now && !fresh) {
        if (hit.error !== undefined) throw new FetchError(hit.error);
        return hit.value;
    }
    try {
        const { json, ttl } = await identityDeps.fetchJson(url);
        remember(url, { value: json, expires: now + Math.min(ttl ?? DEFAULT_TTL, MAX_TTL) });
        return json;
    } catch (err: any) {
        remember(url, { error: err.message, expires: now + FAILURE_TTL });
        throw err;
    }
}

const isHttpsUrl = (v: unknown): v is string => {
    try {
        return typeof v == 'string' && new URL(v).protocol == 'https:';
    } catch {
        return false;
    }
};

// The issuer and the JWK Set URL of a domain, from the first link to its keys in host-meta.json.
async function discover(host: string): Promise<{ issuer: string, jwksUri: string }> {
    const hostMeta = `https://${host}/.well-known/host-meta.json`;
    const now = time.now().getTime();
    if (!cache.has(hostMeta)) {
        discoveries = discoveries.filter(t => t > now - 60_000);
        if (discoveries.length >= MAX_DISCOVERIES_PER_MINUTE) throw invalid('Too many new domains at the moment; try again in a minute');
        discoveries.push(now);
    }
    let meta;
    try {
        meta = await cachedJson(hostMeta);
    } catch (err: any) {
        log.info('Discovery of {0} failed: {1}', host, err.message);
        throw invalid(`The keys of ${host} could not be found: ${err.message}`);
    }
    const link = Array.isArray(meta?.links) ? meta.links.find((l: any) => l?.rel == IDENTITY_KEYS_REL) : undefined;
    const issuer = link?.properties?.[ISSUER_PROP];
    if (!isHttpsUrl(link?.href) || typeof issuer != 'string' || !issuer)
        throw invalid(`${host} issues no identity tokens: ${hostMeta} has no link with the relation ${IDENTITY_KEYS_REL}, an https href and the property ${ISSUER_PROP}`);
    return { issuer, jwksUri: link.href };
}

// The RSA key with the given kid from the JWK Set, fetched again (at most every 5 minutes) if it lacks it.
async function signingKey(jwksUri: string, kid: string): Promise<KeyObject> {
    const find = (jwks: any) => Array.isArray(jwks?.keys) ? jwks.keys.find((k: any) => k?.kid == kid && k?.kty == 'RSA') : undefined;
    let jwk;
    try {
        jwk = find(await cachedJson(jwksUri));
        const now = time.now().getTime();
        if (!jwk && (jwksFetched.get(jwksUri) ?? 0) < now - JWKS_REFETCH) {
            jwksFetched.set(jwksUri, now);
            jwk = find(await cachedJson(jwksUri, true));
        }
    } catch (err: any) {
        throw invalid(`The keys at ${jwksUri} could not be read: ${err.message}`);
    }
    if (!jwk) throw invalid(`The key ${kid} is not in ${jwksUri}`);
    let key: KeyObject;
    try {
        key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    } catch {
        throw invalid(`The key ${kid} in ${jwksUri} is not a valid RSA key`);
    }
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw invalid(`The key ${kid} has fewer than 2048 bits`);
    return key;
}

const MAX_TOKEN_LENGTH = 8192;

function decodePart(part: string): any {
    try {
        return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    } catch {
        return undefined;
    }
}

// The host of a canonical identity URL, https://<host>/: lower-case ASCII host, no port, path "/".
function subjectHost(sub: unknown): string | undefined {
    if (typeof sub != 'string') return undefined;
    let url: URL;
    try {
        url = new URL(sub);
    } catch {
        return undefined;
    }
    const host = url.hostname;
    if (url.href != sub || url.protocol != 'https:' || url.port || url.pathname != '/' || url.search || url.hash || url.username || url.password) return undefined;
    if (host == 'localhost' || /\.(local|localhost)$/.test(host) || isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.')) return undefined;
    return host;
}

/**
 * Checks an identity token for one of the `audiences` (the server's origins), as Identity Tokens "Checking a token"
 * describes.
 * `read` says whether the request is a GET or HEAD of a feed, the only use for read tokens. Throws
 * IdentityError.
 */
export async function verifyIdentityToken(token: string, audiences: string[], read: boolean): Promise<Identity> {
    // Tokens are a few hundred bytes to a few KB: longer ones, or other characters than base64url, aren't ours to read.
    if (token.length > MAX_TOKEN_LENGTH || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw invalid('The token is not a JWT');
    const parts = token.split('.');
    if (parts.length != 3) throw invalid('The token is not a JWT');
    const header = decodePart(parts[0]), claims = decodePart(parts[1]);
    if (!header || !claims || typeof claims != 'object') throw invalid('The token is not a JWT');
    // The kid is quoted in error messages and looked up: a short id.
    if (!['at+jwt', 'application/at+jwt'].includes(header.typ) || header.alg != 'RS256' || typeof header.kid != 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(header.kid))
        throw invalid('The token must be an RS256 JWT of type at+jwt with a kid of at most 128 letters, digits and _ . : -');
    if (typeof claims.aud != 'string' || !audiences.includes(claims.aud)) throw invalid(`The token is not for ${audiences[0]}`);
    const now = Math.floor(time.now().getTime() / 1000);
    const { exp, iat, scope } = claims;
    if (!Number.isInteger(exp) || !Number.isInteger(iat)) throw invalid('The token lacks exp or iat');
    if (exp <= now - SKEW) throw invalid('The token has expired');
    if (iat > now + SKEW) throw invalid('The token was issued in the future');
    if (scope === undefined) {
        if (exp - iat > MAX_ACTION_LIFETIME) throw invalid('The token lives too long');
    } else if (scope == 'read') {
        if (exp - iat > MAX_READ_LIFETIME) throw invalid('The token lives too long');
        if (!read) throw new IdentityError(403, 'A read token can only be used to read feeds', 'insufficient_scope');
    } else
        throw invalid('The token has an unknown scope');
    if (typeof claims.iss != 'string' || typeof claims.client_id != 'string' || typeof claims.jti != 'string')
        throw invalid('The token lacks iss, client_id or jti');
    const host = subjectHost(claims.sub);
    if (!host) throw invalid('The token\'s sub is not an identity URL like https://tim.example.com/');

    const { issuer, jwksUri } = await discover(host);
    if (issuer != claims.iss) throw invalid(`The token was not issued by the issuer of ${host}`);
    const key = await signingKey(jwksUri, header.kid);
    if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url')))
        throw invalid('The token\'s signature is not valid');

    // Tokens for actions are good for one request; read tokens are meant to be used many times.
    if (scope === undefined) {
        for (const [jti, until] of seenJtis)
            if (until < now - SKEW) seenJtis.delete(jti);
        const id = `${claims.iss} ${claims.jti}`;
        if (seenJtis.has(id)) throw invalid('The token has been used before');
        seenJtis.set(id, exp);
    }
    return { host, clientId: claims.client_id, read: scope == 'read' };
}

// The bearer token of a request, if any.
export function bearerToken(headers: Record<string, string>): string | undefined {
    const header = headers?.authorization ?? headers?.Authorization;
    return header ? /^Bearer\s+(\S+)\s*$/i.exec(header)?.[1] : undefined;
}
