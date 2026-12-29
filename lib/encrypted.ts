// encrypted submissions: the author feed is a JWE (RFC 7516) in the flattened JSON serialization, encrypted with
// AES-256-GCM and a key that is used once (`alg: dir`), which comes with the webmention as `source_key`.
import type { Config, SpaceConfig } from './config';
import { commentUrl } from './urls';

/** The one content encryption algorithm of Encrypted Submissions, by its JWE name. */
export const SUBMISSION_ENCRYPTION = 'A256GCM';
const JWE_MEMBERS = ['protected', 'iv', 'ciphertext', 'tag'];

/** Whether the space takes encrypted submissions, and its feeds announce it: the key needs HTTPS. */
export const takesEncrypted = (config: Config, space: SpaceConfig) => commentUrl(config, space).startsWith('https:');

/** A source that can't be decrypted, with the failure code of Encrypted Submissions. The message quotes nothing. */
export class EncryptionError extends Error {
    constructor(public code: 'source-key-missing' | 'encryption-unsupported' | 'decryption-failed', message: string) {
        super(message);
    }
}

// Strict base64url without padding: undefined for anything else, also for stray bits at the end.
function fromBase64url(s: unknown): Buffer<ArrayBuffer> | undefined {
    if (typeof s != 'string') return undefined;
    const bytes = Buffer.from(s, 'base64url');
    return bytes.toString('base64url') == s ? bytes : undefined;
}

function parseObject(s: string): Record<string, unknown> | undefined {
    try {
        const o = JSON.parse(s);
        return o && typeof o == 'object' && !Array.isArray(o) ? o : undefined;
    } catch {
        return undefined;
    }
}

// The JWE in a fetched document, or undefined if it isn't one.
function parseJwe(body: string): Record<string, unknown> | undefined {
    const o = parseObject(body.replace(/^\uFEFF/, ''));
    return typeof o?.protected == 'string' && typeof o.ciphertext == 'string' && o.version === undefined ? o : undefined;
}

/**
 * The author feed in a fetched source: `body` as it is, or decrypted with `key` (base64url). Throws EncryptionError if it
 * can't be decrypted, or if there is a key without encryption or encryption without a key.
 */
export async function decryptSource(body: string, key?: string): Promise<string> {
    const jwe = parseJwe(body);
    if (!jwe && !key) return body;
    if (!jwe) throw new EncryptionError('decryption-failed', 'The source is not encrypted, but the webmention has a source_key');
    if (!key) throw new EncryptionError('source-key-missing', 'The source is encrypted, but the webmention has no source_key');
    const header = parseObject(fromBase64url(jwe.protected)?.toString() ?? '');
    if (Object.keys(jwe).some(k => !JWE_MEMBERS.includes(k)) || header?.alg != 'dir' || header.enc != SUBMISSION_ENCRYPTION
        || header.zip !== undefined || header.crit !== undefined)
        throw new EncryptionError('encryption-unsupported', 'The source is encrypted in a way that this server does not support');
    const [iv, ciphertext, tag] = [jwe.iv, jwe.ciphertext, jwe.tag].map(fromBase64url);
    const failed = () => new EncryptionError('decryption-failed', 'The source can not be decrypted with the source_key');
    // A shorter tag would be easier to forge.
    if (iv?.length != 12 || tag?.length != 16 || !ciphertext) throw failed();
    try {
        const cryptoKey = await crypto.subtle.importKey('raw', Buffer.from(key, 'base64url'), 'AES-GCM', false, ['decrypt']);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: Buffer.from(jwe.protected as string), tagLength: 128 },
            cryptoKey, Buffer.concat([ciphertext, tag]));
        return Buffer.from(plain).toString();
    } catch {
        throw failed();
    }
}

// Failures whose texts quote nothing of the submission.
const PLAIN_FAILURES = new Set([
    'source-key-missing', 'encryption-unsupported', 'decryption-failed', 'fetch-failed', 'item-not-found', 'ambiguous-source',
    'in-reply-to-missing', 'socialspec-missing', 'title-required', 'title-not-allowed', 'title-too-long', 'empty-content', 'too-short', 'too-long',
    'edit-not-allowed', 'target-gone', 'comments-disabled', 'max-depth', 'comment-limit', 'restricted', 'access-check-failed',
]);
const PRIVATE_TEXTS: Record<string, string> = {
    'invalid-feed': 'The decrypted source is not a valid feed',
    'in-reply-to-mismatch': 'inReplyTo does not match the target',
    'socialspec-mismatch': 'The socialspec account must have the host name of the source feed',
    'reaction-not-allowed': 'This reaction is not allowed here',
};

/** The failure of an encrypted submission for its public status page, whose text quotes nothing of what was encrypted. */
export const privateFailure = <F extends { code: string, text: string }>(failure: F): F => PLAIN_FAILURES.has(failure.code) ? failure
    : { ...failure, text: PRIVATE_TEXTS[failure.code] ?? 'The formatting of the submission is not allowed here' };
