import type { Site } from '../src/data';
import { footer } from '../src/view';

describe('footer()', () => {
    it('says what the site is, and that writing needs a client', () => {
        const site = { origin: 'https://forum.example', host: 'forum.example', props: {}, pages: [], boards: [], links: [] } as unknown as Site;
        const foot = footer(site);
        expect(foot.textContent).toContain('This is a Big Wide forum, running on rssmention.');
        expect(foot.textContent).toContain('To post, comment or react, you need an app that supports Big Wide.');
        expect([...foot.querySelectorAll('a')].map(a => a.getAttribute('href')))
            .toEqual(['https://bigwide.net/', 'https://bigwide.net/software/rssmention/', 'https://downread.com/']);
    });
});
