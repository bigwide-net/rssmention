// Passkey ceremonies (WebAuthn) for the dashboard, as in pups-core's passkeys.ts (which Masthead uses): the store
// keeps the passkeys and the challenges; this module creates the options and checks the browser's responses. User
// verification is always required.
import {
    generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';

export interface Passkey {
    id: string;
    // base64url of the COSE public key
    publicKey: string;
    counter: number;
    transports: string[];
}

export type ChallengePurpose = 'auth' | 'register';

// Issues WebAuthn challenges and takes each one once.
export interface ChallengeStore {
    issue(purpose: ChallengePurpose): string;
    // True for a challenge issued for this purpose that hasn't expired and wasn't taken before, then never again.
    take(challenge: string, purpose: ChallengePurpose): boolean;
}

export interface RelyingParty {
    // the domain the passkeys belong to
    id: string;
    // shown by the authenticator
    name: string;
    // the origin of the pages that run the ceremonies
    origin: string;
}

export const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
export const fromB64url = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

// Request options for an assertion with one of `passkeys`, or undefined if there are none.
export async function authenticationOptions(rp: RelyingParty, passkeys: Passkey[], challenges: ChallengeStore): Promise<object | undefined> {
    if (!passkeys.length) return undefined;
    return generateAuthenticationOptions({
        rpID: rp.id,
        userVerification: 'required',
        allowCredentials: passkeys.map(p => ({ id: p.id, transports: p.transports as any })),
        challenge: challenges.issue('auth'),
        timeout: 120_000,
    });
}

// Creation options for a new passkey. `existing` passkeys can't be registered again.
export function registrationOptions(rp: RelyingParty, user: { id: string, name: string }, existing: Passkey[], challenges: ChallengeStore): Promise<object> {
    return generateRegistrationOptions({
        rpName: rp.name,
        rpID: rp.id,
        userID: new TextEncoder().encode(user.id),
        userName: user.name,
        userDisplayName: user.name,
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        excludeCredentials: existing.map(p => ({ id: p.id, transports: p.transports as any })),
        challenge: challenges.issue('register'),
        timeout: 300_000,
    });
}

// A passkey response from the browser (JSON), or undefined if it isn't one.
export function parsePasskeyResponse(json: string): Record<string, any> | undefined {
    try {
        const r = JSON.parse(json);
        return r && typeof r == 'object' && !Array.isArray(r) ? r : undefined;
    } catch {
        return undefined;
    }
}

// Takes the response's challenge (base64url of the challenge string in clientDataJSON) from the store. Returns it
// as sent, for the verification, or undefined.
function take(response: Record<string, any>, purpose: ChallengePurpose, challenges: ChallengeStore): string | undefined {
    try {
        const sent = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8')).challenge;
        if (typeof sent != 'string') return undefined;
        const challenge = new TextDecoder('utf-8', { fatal: true }).decode(fromB64url(sent));
        return challenges.take(challenge, purpose) ? sent : undefined;
    } catch {
        return undefined;
    }
}

// Verifies a passkey registration (JSON from the browser). Returns the new passkey, or an error message.
export async function verifyRegistration(json: string, rp: RelyingParty, challenges: ChallengeStore): Promise<Passkey | string> {
    const response = parsePasskeyResponse(json);
    if (!response) return 'The passkey registration could not be read. Try again.';
    const challenge = take(response, 'register', challenges);
    if (!challenge) return 'The passkey registration expired. Try again.';
    try {
        const v = await verifyRegistrationResponse({
            response: response as any, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true,
        });
        if (!v.verified) return 'The passkey registration could not be verified.';
        const c = v.registrationInfo.credential;
        return { id: c.id, publicKey: b64url(c.publicKey), counter: c.counter, transports: c.transports ?? [] };
    } catch (e) {
        return `The passkey registration could not be verified: ${(e as Error).message}`;
    }
}

// Verifies an assertion (JSON from the browser) with one of `passkeys`. Returns the passkey and its new signature
// counter, or undefined if the assertion fails for any reason.
export async function verifyAssertion<P extends Passkey>(json: string, rp: RelyingParty, passkeys: P[], challenges: ChallengeStore):
    Promise<{ passkey: P, counter: number } | undefined> {
    const response = parsePasskeyResponse(json);
    const passkey = response && passkeys.find(p => p.id == response.id);
    if (!passkey) return undefined;
    const challenge = take(response, 'auth', challenges);
    if (!challenge) return undefined;
    try {
        const v = await verifyAuthenticationResponse({
            response: response as any, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true,
            credential: { id: passkey.id, publicKey: fromB64url(passkey.publicKey), counter: passkey.counter, transports: passkey.transports as any },
        });
        if (v.verified) return { passkey, counter: v.authenticationInfo.newCounter };
    } catch { }
    return undefined;
}
