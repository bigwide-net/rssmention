import { formatRoute, parseRoute, type Route } from '../src/router';

const pretty = {pretty: true, root: true};
const query = {pretty: false, root: false};

describe('routes', () => {
    const routes: Route[] = [
        {page: 'home'},
        {page: 'board', board: 'general'},
        {page: 'board', board: 'general', archive: 3},
        {page: 'post', board: 'general', post: 'Ab3dE5gH1k'},
        {page: 'post', board: 'general', post: 'Ab3dE5gH1k', archive: 0},
        {page: 'post', board: 'help', post: 'tag:x.example,2026:post/7 ü'},
        {page: 'page', name: 'rules'},
    ];

    test.each(routes)('%j survives both URL styles', route => {
        for (const style of [pretty, query]) {
            const url = new URL(formatRoute(route, style), 'https://f.example');
            expect(parseRoute(url.pathname, url.search)).toEqual({archive: undefined, ...route, ...(route.page == 'home' || route.page == 'page' ? {archive: undefined} : {})});
        }
    });

    test('pretty URLs', () => {
        expect(formatRoute({page: 'post', board: 'general', post: 'Ab3dE5gH1k', archive: 2}, pretty, '#Ab3dE5gH1k-0a1b2'))
            .toBe('/p/board/general/archive/2/post/Ab3dE5gH1k#Ab3dE5gH1k-0a1b2');
        expect(formatRoute({page: 'board', board: 'general'}, query)).toBe('/index.html?show=board&board=general');
        expect(formatRoute({page: 'home'}, pretty)).toBe('/');
    });

    test('rejects what is no page', () => {
        expect(parseRoute('/p/board/General', '')).toEqual({page: 'notfound'});
        expect(parseRoute('/p/board/general/archive/x', '')).toEqual({page: 'notfound'});
        expect(parseRoute('/p/board/general/post', '')).toEqual({page: 'notfound'});
        expect(parseRoute('/p/other', '')).toEqual({page: 'notfound'});
        expect(parseRoute('/p/board/general/post/%E0%A4%A', '')).toEqual({page: 'notfound'});
        expect(parseRoute('/index.html', '?show=board&board=general&archive=-1')).toEqual({page: 'notfound'});
        expect(parseRoute('/elsewhere', '')).toEqual({page: 'notfound'});
    });
});
