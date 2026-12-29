process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import request from 'supertest';
import { createApp } from '../controller';
import { websubIdle } from '../handler/websub';
import { ConfigError, parseConfig } from '../lib/config';
import { isValidGuid, MAX_DEPTH } from '../lib/ids';
import { verifyIdentityToken } from '../lib/identity';
import { getClientIp } from '../lib/limits.middleware';
import { testConfig } from './helpers';

const G = 'https://rm.example/groups/twowaves';
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

describe('input validation', () => {
    it('limits comment guids to MAX_DEPTH levels, and maxDepth to the same', () => {
        expect(isValidGuid('P000000001' + '-aaaaa'.repeat(MAX_DEPTH))).toBe(true);
        expect(isValidGuid('P000000001' + '-aaaaa'.repeat(MAX_DEPTH + 1))).toBe(false);
        const config = (maxDepth: number) => JSON.stringify({
            baseUrl: 'https://rm.example/', groups: { g: { name: 'n', topic: 't', adminToken: 'abcdefghijklmn', submissionRules: { comments: { maxDepth } } } },
        });
        expect(() => parseConfig(config(MAX_DEPTH), {})).not.toThrow();
        expect(() => parseConfig(config(MAX_DEPTH + 1), {})).toThrow(ConfigError);
    });

    it('takes only IP addresses from the client IP headers', () => {
        const req = (headers: Record<string, string>) => ({ headers, ip: '10.0.0.1', socket: {} }) as any;
        expect(getClientIp(req({ 'cf-connecting-ip': '203.0.113.7' }))).toBe('203.0.113.7');
        expect(getClientIp(req({ 'cf-connecting-ip': 'random-' + 'x'.repeat(500) }))).toBe('10.0.0.1');
        expect(getClientIp(req({ 'x-forwarded-for': '1.2.3.4, junk' }))).toBe('10.0.0.1');
        expect(getClientIp(req({ 'x-forwarded-for': 'junk, 2001:db8::1' }))).toBe('2001:db8::1');
    });

    it('refuses identity tokens that are too long, not base64url, or with a kid that is no short id', async () => {
        const token = (kid: unknown) => `${b64({ typ: 'at+jwt', alg: 'RS256', kid })}.${b64({ aud: 'https://rm.example' })}.c2ln`;
        for (const t of ['a'.repeat(9000), 'a.b\n.c', token('k\n<script>'), token('k'.repeat(129))])
            await expect(verifyIdentityToken(t, ['https://rm.example'], true)).rejects.toThrow(/not a JWT|kid of at most 128/);
    });

    describe('over HTTP', () => {
        let cleanup: () => void;
        let app: ReturnType<typeof createApp>;
        beforeEach(() => {
            ({ cleanup } = testConfig());
            app = createApp({ happyServer: false });
        });
        afterEach(async () => {
            await websubIdle();
            cleanup();
        });

        it('refuses WebSub callbacks with control characters and secrets that are not printable ASCII', async () => {
            const hub = (form: Record<string, string>) => request(app).post('/websub').type('form')
                .send({ 'hub.mode': 'subscribe', 'hub.topic': `${G}/posts.json`, 'hub.callback': 'https://a.example/cb', ...form });
            expect((await hub({ 'hub.callback': 'https://a.example/c\u0000b' })).status).toBe(400);
            expect((await hub({ 'hub.callback': 'https://a.example/c‮b' })).status).toBe(400);
            expect((await hub({ 'hub.secret': 'top\nsecret' })).status).toBe(400);
            expect((await hub({ 'hub.secret': 'café' })).status).toBe(400);
            expect((await hub({ 'hub.secret': 'top secret' })).status).toBe(202);
        });

        it('serves feeds so that a browser runs nothing in them', async () => {
            const res = await request(app).get('/groups/twowaves/posts.xml');
            expect([res.status, res.headers['x-content-type-options'], res.headers['content-security-policy']]).toEqual([200, 'nosniff', "sandbox; default-src 'none'"]);
        });
    });
});
