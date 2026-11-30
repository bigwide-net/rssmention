process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { createApp } from '../controller';
import { ConfigError, loadConfig, parseConfig, setConfig } from '../lib/config';

const group = (name: string) => ({ name, topic: 't', adminToken: 'abcdefghijklmn' });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('forum', () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(path.join(os.tmpdir(), 'rssmention-forum-'));
        writeFileSync(path.join(dir, 'avatar.PNG'), PNG);
        writeFileSync(path.join(dir, 'index.md'), '# Welcome\n\nHello **forum**.\n');
    });

    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const config = (forum: any, top: any = {}) => JSON.stringify({
        baseUrl: 'https://forum.example/',
        groups: { a: group('Group A'), b: group('Group B'), c: group('Group C') },
        forum,
        ...top,
    });
    const parse = (forum: any, top: any = {}) => parseConfig(config(forum, top), {}, dir);

    describe('config', () => {
        it('is optional', () => {
            expect(parse(undefined).forum).toBeUndefined();
        });

        it('reads the avatar and the home page relative to the config file', () => {
            const file = path.join(dir, 'rssmention.json5');
            writeFileSync(file, config({ name: 'F', description: 'D', avatar: 'avatar.PNG', homepage: 'index.md', groups: ['c', 'a'] }));
            const forum = loadConfig(file).forum!;
            expect(forum).toMatchObject({ name: 'F', description: 'D', homepage: '# Welcome\n\nHello **forum**.\n', groups: ['c', 'a'] });
            expect(forum.avatar).toEqual({ ext: 'png', contentType: 'image/png', data: PNG });
        });

        it('lists all groups in config order by default', () => {
            expect(parse({ name: 'F' }).forum!.groups).toEqual(['a', 'b', 'c']);
        });

        it.each([
            [{}, /forum.name/],
            [{ name: 'F', groups: [] }, /forum.groups/],
            [{ name: 'F', groups: ['a', 'x'] }, /unknown group x/],
            [{ name: 'F', groups: ['a', 'a'] }, /listed twice/],
            [{ name: 'F', avatar: 'index.md' }, /forum.avatar must be an image/],
            [{ name: 'F', avatar: 'missing.png' }, /cannot read missing.png/],
            [{ name: 'F', homepage: 'missing.md' }, /cannot read missing.md/],
            [{ name: 'F', banner: 'x' }, /unknown key banner/],
        ])('rejects %j', (forum, message) => {
            expect(() => parse(forum)).toThrow(ConfigError);
            expect(() => parse(forum)).toThrow(message);
        });

        it('needs a baseUrl without path', () => {
            expect(() => parse({ name: 'F' }, { baseUrl: 'https://example.com/rm' })).toThrow(/root of its host/);
        });
    });

    describe('endpoints', () => {
        const app = () => createApp({ happyServer: false });

        it('serves host-meta.json with the forum properties and the group feeds in order', async () => {
            setConfig(parse({ name: 'The Forum', description: 'All about feeds', avatar: 'avatar.PNG', homepage: 'index.md', groups: ['b', 'a'] }));
            const res = await request(app()).get('/.well-known/host-meta.json').expect(200);
            expect(res.headers['content-type']).toMatch(/^application\/json/);
            expect(res.headers['access-control-allow-origin']).toBe('*');
            expect(res.body).toEqual({
                properties: {
                    'https://bigwide.net/ns/title': 'The Forum',
                    'https://bigwide.net/ns/summary': 'All about feeds',
                    'https://bigwide.net/ns/avatar': 'https://forum.example/icon.png',
                },
                links: [
                    { rel: 'https://bigwide.net/ns/feed', type: 'application/feed+json', href: 'https://forum.example/groups/b/posts.json', titles: { default: 'Group B' } },
                    { rel: 'https://bigwide.net/ns/feed', type: 'application/feed+json', href: 'https://forum.example/groups/a/posts.json', titles: { default: 'Group A' } },
                    { rel: 'https://bigwide.net/ns/webpup-pages', type: 'text/markdown', href: 'https://forum.example/index.md',
                        properties: { 'https://bigwide.net/ns/webpup-homepage': 'true' } },
                ],
            });
        });

        it('serves the home page and the avatar', async () => {
            setConfig(parse({ name: 'F', avatar: 'avatar.PNG', homepage: 'index.md' }));
            const md = await request(app()).get('/index.md').expect(200);
            expect(md.headers['content-type']).toBe('text/markdown; charset=utf-8');
            expect(md.headers['content-security-policy']).toBe('sandbox');
            expect(md.text).toBe('# Welcome\n\nHello **forum**.\n');
            const icon = await request(app()).get('/icon.png').expect(200);
            expect(icon.headers['content-type']).toBe('image/png');
            expect(icon.headers['x-content-type-options']).toBe('nosniff');
            expect(Buffer.compare(icon.body, PNG)).toBe(0);
            await request(app()).get('/icon.jpg').expect(404);
        });

        it('has only what is configured', async () => {
            setConfig(parse({ name: 'F' }));
            const res = await request(app()).get('/.well-known/host-meta.json').expect(200);
            expect(res.body.properties).toEqual({ 'https://bigwide.net/ns/title': 'F' });
            expect(res.body.links).toHaveLength(3);
            await request(app()).get('/index.md').expect(404);
            await request(app()).get('/icon.png').expect(404);
        });

        it('serves nothing without a forum', async () => {
            setConfig(parse(undefined));
            await request(app()).get('/.well-known/host-meta.json').expect(404);
            await request(app()).get('/index.md').expect(404);
        });
    });
});
