process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { createApp } from '../controller';
import { ConfigError, loadConfig, parseConfig, setConfig } from '../lib/config';

const group = (name: string) => ({ name, topic: 't', adminToken: 'abcdefghijklmn' });
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FEED = 'https://bigwide.net/ns/feed';
const feedLink = (id: string, name: string, posting = 'open') =>
    ({ rel: FEED, type: 'application/feed+json', href: `https://rm.example/groups/${id}/posts.json`, titles: { default: name },
        properties: { 'https://bigwide.net/ns/posting': posting, 'https://bigwide.net/ns/posting-via': 'feed-submissions' } });
const restricted = (href: string, title: string) =>
    ({ rel: FEED, type: 'application/feed+json', href, titles: { default: title }, properties: { 'https://bigwide.net/ns/access': 'restricted' } });
const queueLink = (id: string, name: string) => restricted(`https://rm.example/groups/${id}/queue.json`, `${name}: moderation queue`);
const COMBINED_QUEUE = restricted('https://rm.example/queue.json', 'All moderation queues');

describe('forums', () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(path.join(os.tmpdir(), 'rssmention-forum-'));
        writeFileSync(path.join(dir, 'avatar.PNG'), PNG);
        writeFileSync(path.join(dir, 'index.md'), '# Welcome\n\nHello **forum**.\n');
    });

    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const config = (forums: any, top: any = {}) => JSON.stringify({
        baseUrl: 'https://rm.example/',
        groups: { a: group('Group A'), b: group('Group B'), c: group('Group C') },
        forums,
        ...top,
    });
    const parse = (forums: any, top: any = {}) => parseConfig(config(forums, top), {}, dir);

    describe('config', () => {
        it('is optional', () => {
            expect(parse(undefined).forums).toEqual([]);
        });

        it('reads the avatars and home pages relative to the config file', () => {
            const file = path.join(dir, 'rssmention.json5');
            writeFileSync(file, config([{ host: 'f.example', name: 'F', description: 'D', avatar: 'avatar.PNG', homepage: 'index.md', groups: ['c', 'a'] }]));
            const [forum] = loadConfig(file).forums;
            expect(forum).toMatchObject({ host: 'f.example', name: 'F', description: 'D', homepage: '# Welcome\n\nHello **forum**.\n', groups: ['c', 'a'] });
            expect(forum.avatar).toEqual({ ext: 'png', contentType: 'image/png', data: PNG });
        });

        it('lists all groups in config order by default, and normalizes the host', () => {
            const [forum, all] = parse([{ host: 'Forum.Example.', name: 'F' }, { host: '*', name: 'All' }]).forums;
            expect(forum).toMatchObject({ host: 'forum.example', groups: ['a', 'b', 'c'] });
            expect(all.host).toBe('*');
        });

        it.each([
            [[{ host: 'f.example' }], /forums\[0\]\.name/],
            [[{ name: 'F' }], /forums\[0\]\.host/],
            [[{ host: 'https://f.example', name: 'F' }], /must be a host name/],
            [[{ host: 'f.example:8080', name: 'F' }], /must be a host name/],
            [[{ host: '*.example', name: 'F' }], /must be a host name/],
            [[{ host: 'f.example', name: 'F' }, { host: 'F.example', name: 'G' }], /forums\[1\]: the host f.example has a forum already/],
            [[{ host: 'f.example', name: 'F', groups: [] }], /forums\[0\]\.groups/],
            [[{ host: 'f.example', name: 'F', groups: ['a', 'x'] }], /unknown group x/],
            [[{ host: 'f.example', name: 'F', groups: ['a', 'a'] }], /listed twice/],
            [[{ host: 'f.example', name: 'F', groups: ['a', { url: 'https://x.example/feed.json' }] }], /groups\[1\]\.title/],
            [[{ host: 'f.example', name: 'F', groups: [{ url: 'ftp://x.example/f', title: 'X' }] }], /groups\[0\]\.url must be an absolute http\(s\) URL/],
            [[{ host: 'f.example', name: 'F', groups: [{ url: 'https://x.example/f', title: 'X', format: 'html' }] }], /format must be json, rss or atom/],
            [[{ host: 'f.example', name: 'F', groups: [{ url: 'https://x.example/f', title: 'X', posting: 'some' }] }], /posting must be open or restricted/],
            [[{ host: 'f.example', name: 'F', groups: [{ url: 'https://x.example/f', title: 'X', icon: 'i.png' }] }], /unknown key icon/],
            [[{ host: 'f.example', name: 'F', groups: [{ url: 'https://x.example/f', title: 'X' }, { url: 'https://x.example/f', title: 'Y' }] }], /listed twice/],
            [[{ host: 'f.example', name: 'F', groups: [5] }], /groups\[0\] must be a group id/],
            [[{ host: 'f.example', name: 'F', groups: [{ group: 'x', title: 'X' }] }], /unknown group x/],
            [[{ host: 'f.example', name: 'F', groups: [{ group: 'a', name: 'A' }] }], /groups\[0\]: unknown key name/],
            [[{ host: 'f.example', name: 'F', groups: [{ group: 'a', title: '' }] }], /groups\[0\]\.title must be a non-empty string/],
            [[{ host: 'f.example', name: 'F', about: 'missing.md' }], /cannot read missing.md/],
            [[{ host: 'f.example', name: 'F', avatar: 'index.md' }], /avatar must be an image/],
            [[{ host: 'f.example', name: 'F', avatar: 'missing.png' }], /cannot read missing.png/],
            [[{ host: 'f.example', name: 'F', homepage: 'missing.md' }], /cannot read missing.md/],
            [[{ host: 'f.example', name: 'F', banner: 'index.md' }], /banner must be an image/],
            [[{ host: 'f.example', name: 'F', links: {} }], /links must be an array/],
            [[{ host: 'f.example', name: 'F', links: ['https://x.example/'] }], /links\[0\] must be an object/],
            [[{ host: 'f.example', name: 'F', links: [{ title: 'X' }] }], /links\[0\] needs either url or profile/],
            [[{ host: 'f.example', name: 'F', links: [{ url: 'https://x.example/', profile: 'x.example' }] }], /needs either url or profile/],
            [[{ host: 'f.example', name: 'F', links: [{ url: 'mailto:a@x.example' }] }], /links\[0\]\.url must be an absolute http\(s\) URL/],
            [[{ host: 'f.example', name: 'F', links: [{ profile: 'https://x.example/about' }] }], /links\[0\]\.profile must be a domain/],
            [[{ host: 'f.example', name: 'F', links: [{ profile: 'x.example', label: 'X' }] }], /links\[0\]: unknown key label/],
            [[{ host: 'f.example', name: 'F', links: [{ profile: 'x.example' }, { profile: 'https://X.example/' }] }], /links: x.example is listed twice/],
            [[{ host: 'f.example', name: 'F', links: [{ url: 'https://x.example' }, { url: 'https://x.example/' }] }], /https:\/\/x.example\/ is listed twice/],
            [[{ host: 'f.example', name: 'F', backup: 5 }], /backup must be a non-empty string/],
            [[{ host: 'f.example', name: 'F', backup: 'backup.json' }], /backup must be an absolute/],
            [[{ host: 'f.example', name: 'F', backup: 'http://b.example/f.json' }], /backup must be an https URL/],
            [[{ host: 'f.example', name: 'F', backup: 'https://www.f.example/b.json' }], /must be on another domain/],
            [[{ host: 'f.example', name: 'F', backup: ['https://b.example/f.json', 'https://B.example/f.json'] }], /listed twice/],
            [{ host: 'f.example', name: 'F' }, /forums must be an array/],
        ])('rejects %j', (forums, message) => {
            expect(() => parse(forums)).toThrow(ConfigError);
            expect(() => parse(forums)).toThrow(message);
        });

        it('takes feeds on other servers as boards, between the groups', () => {
            const [forum] = parse([{ host: 'f.example', name: 'F', groups: ['c',
                { url: 'https://blog.example/feed.json', title: 'The Blog' },
                { url: 'https://news.example/rss', title: 'News', posting: 'open' },
                { url: 'https://x.example/feed', title: 'X', format: 'atom' }, 'a'] }]).forums;
            expect(forum.groups).toEqual(['c', 'a']);
            expect(forum.boards).toEqual([
                { group: 'c' },
                { url: 'https://blog.example/feed.json', title: 'The Blog', type: 'application/feed+json' },
                { url: 'https://news.example/rss', title: 'News', type: 'application/rss+xml', posting: 'open' },
                { url: 'https://x.example/feed', title: 'X', type: 'application/atom+xml' },
                { group: 'a' },
            ]);
        });

        it('reads the banner and the profile links', () => {
            writeFileSync(path.join(dir, 'banner.jpg'), PNG);
            const [forum, plain] = parse([{ host: 'f.example', name: 'F', banner: 'banner.jpg', links: [
                { profile: 'Project.Example', title: 'Part of' },
                { url: 'https://project.example/docs', title: 'Docs' },
                { profile: 'https://other.example/' },
            ] }, { host: 'g.example', name: 'G' }]).forums;
            expect(forum.banner).toEqual({ ext: 'jpg', contentType: 'image/jpeg', data: PNG });
            expect(forum.links).toEqual([
                { kind: 'profile', href: 'https://project.example/', title: 'Part of' },
                { kind: 'web', href: 'https://project.example/docs', title: 'Docs' },
                { kind: 'profile', href: 'https://other.example/' },
            ]);
            expect(plain.banner).toBeUndefined();
            expect(plain.links).toEqual([]);
        });

        it('reads one backup URL or several', () => {
            const backups = (backup?: unknown) => parse([{ host: 'f.example', name: 'F', backup }]).forums[0].backups;
            expect(backups()).toEqual([]);
            // Another domain that only ends alike.
            expect(backups('https://notf.example/b.json')).toEqual(['https://notf.example/b.json']);
            expect(backups(['https://B.example/f.json', 'https://c.example/f.json'])).toEqual(['https://b.example/f.json', 'https://c.example/f.json']);
        });

        it('says that forum is now forums', () => {
            expect(() => parse(undefined, { forum: { name: 'F' } })).toThrow(/forum is now forums/);
        });
    });

    describe('endpoints', () => {
        const app = () => createApp({ happyServer: false });
        const TWO = [
            { host: 'a.example', name: 'Forum A', description: 'All about A', avatar: 'avatar.PNG', homepage: 'index.md', groups: ['b', 'a'] },
            { host: 'b.example', name: 'Forum B', groups: ['c'] },
        ];
        const hostMeta = (headers: Record<string, string>) => {
            const req = request(app()).get('/.well-known/host-meta.json');
            for (const [k, v] of Object.entries(headers)) req.set(k, v);
            return req;
        };

        it('serves each host its forum\'s host-meta.json, with the group feeds in order and the queues as restricted feeds', async () => {
            setConfig(parse(TWO));
            const a = await hostMeta({ Host: 'a.example', 'X-Forwarded-Proto': 'https' }).expect(200);
            expect(a.headers['content-type']).toMatch(/^application\/json/);
            expect(a.headers['access-control-allow-origin']).toBe('*');
            expect(a.body).toEqual({
                properties: {
                    'https://bigwide.net/ns/profile-type': 'forum',
                    'https://bigwide.net/ns/title': 'Forum A',
                    'https://bigwide.net/ns/summary': 'All about A',
                    'https://bigwide.net/ns/avatar': 'https://a.example/icon.png',
                },
                links: [
                    feedLink('b', 'Group B'),
                    feedLink('a', 'Group A'),
                    queueLink('b', 'Group B'),
                    queueLink('a', 'Group A'),
                    COMBINED_QUEUE,
                    { rel: 'https://bigwide.net/ns/pages', type: 'text/markdown', href: 'https://a.example/index.md',
                        properties: { 'https://bigwide.net/ns/webpup-homepage': 'true' } },
                ],
            });
            const b = await hostMeta({ Host: 'B.example:443' }).expect(200);
            expect(b.body).toEqual({ properties: { 'https://bigwide.net/ns/profile-type': 'forum', 'https://bigwide.net/ns/title': 'Forum B' }, links: [feedLink('c', 'Group C'), queueLink('c', 'Group C'), COMBINED_QUEUE] });
            await hostMeta({ Host: 'c.example' }).expect(404);
        });

        it('says who may post to each group (Feed Submissions posting): everybody, the moderators, or nobody', async () => {
            setConfig(parse([{ host: 'a.example', name: 'Forum A' }], { groups: {
                a: group('Group A'),
                b: { ...group('Group B'), submissionRules: { posts: { restricted: true } } },
                c: { ...group('Group C'), submissionRules: { posts: false } },
            } }));
            const links = (await hostMeta({ Host: 'a.example' }).expect(200)).body.links;
            expect(links.slice(0, 3)).toEqual([
                feedLink('a', 'Group A'),
                feedLink('b', 'Group B', 'restricted'),
                { rel: FEED, type: 'application/feed+json', href: 'https://rm.example/groups/c/posts.json', titles: { default: 'Group C' } },
            ]);
        });

        it('gives groups the shorter titles of their boards, also for their moderation queues', async () => {
            setConfig(parse([{ host: 'a.example', name: 'Forum A', groups: [{ group: 'b', title: 'B' }, 'a'] }]));
            const links = (await hostMeta({ Host: 'a.example' }).expect(200)).body.links;
            expect(links.slice(0, 2)).toEqual([feedLink('b', 'B'), feedLink('a', 'Group A')]);
            expect(links.slice(2, 4)).toEqual([queueLink('b', 'B'), queueLink('a', 'Group A')]);
        });

        it('lists feeds on other servers at their place between the groups', async () => {
            setConfig(parse([{ host: 'a.example', name: 'Forum A', groups: ['b',
                { url: 'https://blog.example/feed.json', title: 'The Blog' },
                { url: 'https://other.example/groups/x/posts.json', title: 'X', posting: 'restricted' }, 'a'] }]));
            const links = (await hostMeta({ Host: 'a.example' }).expect(200)).body.links;
            expect(links.slice(0, 4)).toEqual([
                feedLink('b', 'Group B'),
                { rel: FEED, type: 'application/feed+json', href: 'https://blog.example/feed.json', titles: { default: 'The Blog' } },
                { rel: FEED, type: 'application/feed+json', href: 'https://other.example/groups/x/posts.json', titles: { default: 'X' },
                    properties: { 'https://bigwide.net/ns/posting': 'restricted', 'https://bigwide.net/ns/posting-via': 'feed-submissions' } },
                feedLink('a', 'Group A'),
            ]);
            // Moderation queues only for the groups.
            expect(links.slice(4).map((l: any) => l.href)).toEqual(['https://rm.example/groups/b/queue.json', 'https://rm.example/groups/a/queue.json', 'https://rm.example/queue.json']);
        });

        it('serves the forum\'s about.md', async () => {
            writeFileSync(path.join(dir, 'about.md'), '---\nname: Two Waves Forum\n---\nAbout us.\n');
            setConfig(parse([{ host: 'a.example', name: 'Forum A', about: 'about.md' }, { host: 'b.example', name: 'Forum B' }]));
            const res = await request(app()).get('/.well-known/about.md').set('Host', 'a.example').expect(200);
            expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8');
            expect(res.headers['access-control-allow-origin']).toBe('*');
            expect(res.text).toBe('---\nname: Two Waves Forum\n---\nAbout us.\n');
            await request(app()).get('/.well-known/about.md').set('Host', 'b.example').expect(404);
        });

        it('behind Cloudflare: the Host header and CF-Visitor\'s scheme, never X-Forwarded-Host', async () => {
            setConfig(parse(TWO));
            const res = await hostMeta({ Host: 'a.example', 'CF-Ray': '8a1b2c3d4e5f-FRA', 'CF-Visitor': '{"scheme":"https"}', 'X-Forwarded-Host': 'b.example' }).expect(200);
            expect(res.body.properties['https://bigwide.net/ns/title']).toBe('Forum A');
            expect(res.body.properties['https://bigwide.net/ns/avatar']).toBe('https://a.example/icon.png');
        });

        it('behind another proxy: X-Forwarded-Host and X-Forwarded-Proto', async () => {
            setConfig(parse(TWO));
            const res = await hostMeta({ Host: '127.0.0.1:3040', 'X-Forwarded-Host': 'a.example, proxy.internal', 'X-Forwarded-Proto': 'https' }).expect(200);
            expect(res.body.properties['https://bigwide.net/ns/avatar']).toBe('https://a.example/icon.png');
        });

        it('serves the "*" forum to all other hosts, with their own address (local testing)', async () => {
            setConfig(parse([...TWO, { host: '*', name: 'Local', avatar: 'avatar.PNG' }]));
            const res = await hostMeta({ Host: 'localhost:3040' }).expect(200);
            expect(res.body.properties).toEqual({ 'https://bigwide.net/ns/profile-type': 'forum', 'https://bigwide.net/ns/title': 'Local', 'https://bigwide.net/ns/avatar': 'http://localhost:3040/icon.png' });
            expect((await hostMeta({ Host: 'b.example' })).body.properties['https://bigwide.net/ns/title']).toBe('Forum B');
        });

        it('gives the banner and the profile links in host-meta.json, and serves the banner', async () => {
            writeFileSync(path.join(dir, 'banner.jpg'), PNG);
            setConfig(parse([{ host: 'a.example', name: 'Forum A', banner: 'banner.jpg',
                links: [{ profile: 'project.example', title: 'Part of' }, { url: 'https://project.example/' }] }]));
            const res = await hostMeta({ Host: 'a.example', 'X-Forwarded-Proto': 'https' }).expect(200);
            expect(res.body.properties['https://bigwide.net/ns/banner']).toBe('https://a.example/banner.jpg');
            expect(res.body.links.slice(-2)).toEqual([
                { rel: 'https://bigwide.net/ns/profile-link', href: 'https://project.example/', titles: { default: 'Part of' } },
                { rel: 'https://bigwide.net/ns/web-link', href: 'https://project.example/' },
            ]);
            const banner = await request(app()).get('/banner.jpg').set('Host', 'a.example').expect(200);
            expect(banner.headers['content-type']).toBe('image/jpeg');
            expect(banner.headers['content-security-policy']).toBe('sandbox');
            expect(Buffer.compare(banner.body, PNG)).toBe(0);
            await request(app()).get('/banner.png').set('Host', 'a.example').expect(404);
        });

        it('links the backup files in host-meta.json', async () => {
            setConfig(parse([{ host: 'a.example', name: 'Forum A', backup: 'https://a.github.example/backup.json' }]));
            const res = await hostMeta({ Host: 'a.example' }).expect(200);
            expect(res.body.links.at(-1)).toEqual({ rel: 'https://bigwide.net/ns/backup', type: 'application/json', href: 'https://a.github.example/backup.json' });
        });

        it('serves each forum\'s home page and avatar', async () => {
            setConfig(parse(TWO));
            const md = await request(app()).get('/index.md').set('Host', 'a.example').expect(200);
            expect(md.headers['content-type']).toBe('text/markdown; charset=utf-8');
            expect(md.headers['content-security-policy']).toBe('sandbox');
            expect(md.text).toBe('# Welcome\n\nHello **forum**.\n');
            const icon = await request(app()).get('/icon.png').set('Host', 'a.example').expect(200);
            expect(icon.headers['content-type']).toBe('image/png');
            expect(icon.headers['x-content-type-options']).toBe('nosniff');
            expect(Buffer.compare(icon.body, PNG)).toBe(0);
            await request(app()).get('/icon.jpg').set('Host', 'a.example').expect(404);
            // Forum B has neither.
            await request(app()).get('/index.md').set('Host', 'b.example').expect(404);
            await request(app()).get('/icon.png').set('Host', 'b.example').expect(404);
        });

        it('gives the group feeds the group\'s icon, served at /groups/<id>/icon.<ext>, else the forum\'s avatar', async () => {
            writeFileSync(path.join(dir, 'b.svg'), '<svg/>');
            setConfig(parse(TWO, { varDir: dir, groups: { a: group('Group A'), b: { ...group('Group B'), icon: 'b.svg' }, c: group('Group C') } }));
            const feed = (id: string, format: string) => request(app()).get(`/groups/${id}/posts.${format}`).expect(200);
            expect((await feed('b', 'json')).body).toMatchObject({ icon: 'https://rm.example/groups/b/icon.svg', favicon: 'https://rm.example/groups/b/icon.svg' });
            expect((await feed('b', 'xml')).text).toContain('<image><url>https://rm.example/groups/b/icon.svg</url><title>Group B</title>'
                + '<link>https://rm.example/groups/b/posts.xml</link></image>');
            expect((await feed('a', 'json')).body).toMatchObject({ icon: 'https://a.example/icon.png', favicon: 'https://a.example/icon.png' });
            // Forum B has no avatar.
            expect((await feed('c', 'json')).body.icon).toBeUndefined();
            expect((await feed('c', 'xml')).text).not.toContain('<image>');

            const icon = await request(app()).get('/groups/b/icon.svg').expect(200);
            expect(icon.headers['content-type']).toBe('image/svg+xml');
            expect(icon.headers['content-security-policy']).toBe('sandbox');
            await request(app()).get('/groups/b/icon.png').expect(404);
            await request(app()).get('/groups/a/icon.png').expect(404);
        });

        it('serves terms of service that are files at /groups/<id>/tos.<ext>, and gives their URL; URLs stay as they are', async () => {
            writeFileSync(path.join(dir, 'tos.md'), '# Terms\n\nBe nice.\n');
            setConfig(parse(TWO, { varDir: dir, groups: { a: { ...group('Group A'), tos: 'tos.md' }, b: { ...group('Group B'), tos: 'https://b.example/tos.html' }, c: group('Group C') } }));
            const feed = (id: string, format: string) => request(app()).get(`/groups/${id}/posts.${format}`).expect(200);
            expect((await feed('a', 'json')).body._submissions.tos).toBe('https://rm.example/groups/a/tos.md');
            expect((await feed('a', 'xml')).text).toContain('<rm:tos>https://rm.example/groups/a/tos.md</rm:tos>');
            expect((await feed('b', 'json')).body._submissions.tos).toBe('https://b.example/tos.html');
            const tos = await request(app()).get('/groups/a/tos.md').expect(200);
            expect(tos.headers['content-type']).toBe('text/markdown; charset=utf-8');
            expect(tos.headers['access-control-allow-origin']).toBe('*');
            expect(tos.text).toBe('# Terms\n\nBe nice.\n');
            await request(app()).get('/groups/a/tos.html').expect(404);
            await request(app()).get('/groups/b/tos.md').expect(404);
            expect(() => parse(undefined, { groups: { a: { ...group('A'), tos: 'tos.pdf' } } })).toThrow(/groups\.a\.tos must be an http\(s\) URL or a file/);
            expect(() => parse(undefined, { groups: { a: { ...group('A'), tos: 'ftp://x.example/tos.md' } } })).toThrow(/groups\.a\.tos must be an http\(s\) URL/);
            expect(() => parse(undefined, { groups: { a: { ...group('A'), tos: 'missing.md' } } })).toThrow(/cannot read missing.md/);
        });

        it('rejects group icons that are no images', () => {
            expect(() => parse(undefined, { groups: { a: { ...group('A'), icon: 'index.md' } } })).toThrow(/groups\.a\.icon must be an image/);
            expect(() => parse(undefined, { groups: { a: { ...group('A'), icon: 'missing.png' } } })).toThrow(/cannot read missing.png/);
        });

        it('serves nothing without forums', async () => {
            setConfig(parse(undefined));
            await hostMeta({ Host: 'a.example' }).expect(404);
            await request(app()).get('/index.md').set('Host', 'a.example').expect(404);
        });
    });

    describe('web interface (ui)', () => {
        const app = () => createApp({ happyServer: false });
        const get = (url: string, host = 'a.example') => request(app()).get(url).set('Host', host);
        const FORUMS = [
            { host: 'a.example', name: 'Forum A', theme: 'themes/paper.css' },
            { host: 'b.example', name: 'Forum B' },
        ];

        beforeEach(() => {
            mkdirSync(path.join(dir, 'ui'));
            mkdirSync(path.join(dir, 'themes'));
            writeFileSync(path.join(dir, 'ui/index.html'), '<!doctype html><meta name="generator" content="rssmention-ui">');
            writeFileSync(path.join(dir, 'ui/rssmention-ui.js'), 'console.log(1)');
            writeFileSync(path.join(dir, 'ui/rssmention-ui.css'), 'body{}');
            writeFileSync(path.join(dir, 'themes/paper.css'), ':root{--fb-bg:#fff}');
        });

        it('is optional, and reads the build and the themes at startup', () => {
            expect(parse(FORUMS).ui).toBeUndefined();
            const config = parse(FORUMS, { ui: 'ui' });
            expect(config.ui!.script.toString()).toBe('console.log(1)');
            expect(config.forums[0].theme).toBe(':root{--fb-bg:#fff}');
            expect(config.forums[1].theme).toBeUndefined();
        });

        it.each([
            [{ ui: 'missing' }, FORUMS, /ui: cannot read .*index.html/],
            [{ ui: '' }, FORUMS, /ui must be a non-empty string/],
            [{}, [{ host: 'a.example', name: 'A', theme: 'ui/index.html' }], /theme must be a CSS file/],
            [{}, [{ host: 'a.example', name: 'A', theme: 'themes/none.css' }], /cannot read themes\/none.css/],
        ])('rejects %j', (top, forums, message) => {
            expect(() => parse(forums, top)).toThrow(message);
        });

        it('serves the page at /, /index.html and /p/*, on forum hosts only', async () => {
            setConfig(parse(FORUMS, { ui: 'ui' }));
            for (const url of ['/', '/index.html', '/p/board/a/post/Ab3dE5gH1k', '/p/rssmention-ui-probe']) {
                const res = await get(url).expect(200);
                expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
                expect(res.headers['cache-control']).toBe('no-cache');
                expect(res.headers['content-security-policy']).toBeUndefined();
                expect(res.text).toMatch(/generator" content="rssmention-ui"/);
            }
            expect((await get('/', 'c.example').expect(200)).text).toBe('rssmention running');
            await get('/p/board/a', 'c.example').expect(404);
        });

        it('serves the script, the styles, the forum\'s theme and the settings', async () => {
            setConfig(parse(FORUMS, { ui: 'ui' }));
            expect((await get('/rssmention-ui.js').expect('Content-Type', 'text/javascript; charset=utf-8')).text).toBe('console.log(1)');
            expect((await get('/rssmention-ui.css').expect('Content-Type', 'text/css; charset=utf-8')).text).toBe('body{}');
            expect((await get('/theme.css').expect(200)).text).toBe(':root{--fb-bg:#fff}');
            expect((await get('/theme.css', 'b.example').expect(200)).text).toBe('');
            expect((await get('/rssmention-ui-config.json').expect(200)).body).toEqual({ 'theme-selector': false });
        });

        it('without ui: / says that rssmention runs, the rest is not there', async () => {
            setConfig(parse(FORUMS));
            expect((await get('/').expect(200)).text).toBe('rssmention running');
            await get('/index.html').expect(404);
            await get('/p/board/a').expect(404);
            await get('/rssmention-ui.js').expect(404);
            await get('/theme.css').expect(404);
        });
    });
});
