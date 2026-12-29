import express from 'express';
import cors from 'cors';
import type QueryString from 'qs'; // type-only (QueryString.ParsedQs) — no runtime require of qs
import { initHappyServer } from '@downread/happy-server';
import { HttpError } from './lib/exceptions';
import { createRateLimitMiddleware, getClientIp } from './lib/limits.middleware';
import { IncomingHttpRequest, RawResponse } from './lib/server-common';
import { log as rootLog, LogContext } from './lib/log';
import { Config, getConfig, setConfig } from './lib/config';
import { startStatusCleanup } from './lib/status';
import { count, Metric, recordFetch, startStats } from './lib/stats';
import { dashboardMiddleware } from './handler/dashboard';
import { getSpace } from './handler/mention';
import { commentHandler, mentionHandler, startRerating, statusHandler } from './handler/mention';
import { archiveFeedHandler, commentsFeedHandler, feedCommentRepliesHandler, feedPostRepliesHandler, postsFeedHandler, proxyFeedHandler, submissionsHandler } from './handler/feeds';
import {
    approveItemHandler, deleteItemHandler, dismissItemHandler, getFeedPostHandler, getItemHandler, listLogHandler, rejectItemHandler, replaceItemHandler, setCommentingHandler,
} from './handler/admin';
import { forumAboutHandler, forumBannerHandler, forumHomepageHandler, forumIconHandler, forumPageHandler, groupIconHandler, tosHandler, forumUiAssetHandler, hostMetaHandler, rootHandler, UI_ASSET_FILES } from './handler/forum';
import { hubGetHandler, hubHandler, hubPublishHandler, startProxyPolling } from './handler/websub';
import { approveActionHandler, combinedQueueFeedHandler, dismissActionHandler, queueFeedHandler, rejectActionHandler } from './handler/queue';

function convertHeaders(headers: QueryString.ParsedQs | Record<string, any>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const key in headers) {
        const value = headers[key];
        if (value !== undefined)
            result[key] = Array.isArray(value) ? value.join(', ') : (typeof value == 'string' ? value : '<unsupported>');
    }
    return result;
}

export function wrapHandlerExpress(f: (log: LogContext, event: IncomingHttpRequest) => any): express.RequestHandler {
    const headers = {
        'Content-Type': 'application/json',
    };
    return async (req, res) => {
        const log = rootLog.sub('request');
        log.info('request', { method: req.method, path: req.path });
        const event: IncomingHttpRequest = {
            body: req.body,
            queryStringParameters: convertHeaders(req.query),
            headers: convertHeaders(req.headers),
            pathParameters: req.params as Record<string, string>,
            sourceIp: getClientIp(req),
            protocol: req.protocol,
            responseHeaders: {},
        };
        try {
            const responseObject = await f(log, event);
            const status = event.responseStatus ?? 200;
            log.info('Response {0}', status);
            if (responseObject instanceof RawResponse)
                res.set({ ...event.responseHeaders, 'Content-Type': responseObject.contentType }).status(status).send(responseObject.body);
            else
                res.set({ ...headers, ...event.responseHeaders }).status(status).json(responseObject);
        }
        catch (err: any) {
            const status = err.statusCode || 500;
            if (!(err instanceof HttpError))
                log.exception(err);
            else if (status >= 500)
                log.error('{0}: {1}', err.name, err.message);
            else
                log.warning('{0}: {1}', err.name, err.message);
            const body = {
                type: err.name,
                message: (err.statusCode || process.env.DEBUG == 'true') ? err.message : 'Internal error',
                ...((err instanceof HttpError && err.extraData) ? err.extraData : {}),
                ...(process.env.DEBUG == 'true' ? { stack: err.stack } : {}),
            };
            res.set({ ...headers, ...(err instanceof HttpError ? err.headers : {}) }).status(status).json(body);
        }
        finally {
            log.close();
        }
    };
}

// Counts the answered requests of a feed for the dashboard (lib/stats.ts), under its group or feed.
// With `fetchers`, it also remembers the fetcher (user agent and address) of a posts feed, in memory.
function counted(metric: Metric, f: (log: LogContext, event: IncomingHttpRequest) => any, fetchers = false) {
    return async (log: LogContext, event: IncomingHttpRequest) => {
        const result = await f(log, event);
        const space = getSpace(event).path, dashboard = getConfig().dashboard;
        count(space, metric);
        if (fetchers && dashboard) recordFetch(space, event.headers['user-agent'], event.sourceIp, dashboard.recentFetchers);
        return result;
    };
}

export function createApp(options: { happyServer?: boolean } = {}): express.Express {
    const app = express();
    app.set('trust proxy', false);
    // Webmention senders post form-encoded (the spec's format); JSON is accepted as well.
    app.use(express.urlencoded({ extended: false, limit: '16kb' }));
    app.use(express.json({ limit: '64kb' }));
    // The parser's message quotes the body, which may hold a source_key (Encrypted Submissions): neither the log nor
    // the answer repeats it.
    app.use(((err, _req, res, _next) => {
        const status = err.status >= 400 && err.status < 500 ? err.status : 400;
        rootLog.warning('Invalid request body: {0}', status);
        res.status(status).json({ type: 'InvalidRequest', message: status == 413 ? 'The request body is too large' : 'Invalid request body' });
    }) as express.ErrorRequestHandler);
    // Feeds and status pages are public and read by web clients; no credentials are involved.
    // WWW-Authenticate: readers learn from it that the moderation queue takes identity tokens;
    // Authentication-Info: for which domain a feed answered a token (Feed Submissions restricted posts).
    app.use(cors({ origin: '*', exposedHeaders: ['Location', 'Link', 'WWW-Authenticate', 'Authentication-Info'] }));
    const rateLimiter = createRateLimitMiddleware({ maxPerIpPerMinute: 60 });
    app.use(rateLimiter);
    // The dashboard, on a host of its own (config.dashboard)
    app.use(dashboardMiddleware());
    const finishHappyServerInit = options.happyServer !== false ? initHappyServer(app, { vitals: {} }) : undefined;

    // The forum (config.forums): its description, the feeds of its groups, its home page and avatar, and
    // with config.ui the web interface (rssmention-ui). Without it, / only says that rssmention runs.
    app.get('/', wrapHandlerExpress(rootHandler));
    app.get(['/index.html', '/p/*splat'], wrapHandlerExpress(forumPageHandler));
    for (const asset of UI_ASSET_FILES)
        app.get('/' + asset, wrapHandlerExpress(forumUiAssetHandler(asset)));
    app.get('/.well-known/host-meta.json', wrapHandlerExpress(hostMetaHandler));
    app.get('/index.md', wrapHandlerExpress(forumHomepageHandler));
    app.get('/.well-known/about.md', wrapHandlerExpress(forumAboutHandler));
    app.get('/icon.:ext', wrapHandlerExpress(forumIconHandler));
    app.get('/banner.:ext', wrapHandlerExpress(forumBannerHandler));

    // The WebSub hub of the posts feeds
    app.post('/websub', wrapHandlerExpress(hubHandler));
    app.get('/websub', wrapHandlerExpress(hubGetHandler));

    app.get('/groups/:group/icon.:ext', wrapHandlerExpress(groupIconHandler));
    app.get('/groups/:group/tos.:ext', wrapHandlerExpress(tosHandler));
    app.get('/groups/:group/posts.json', wrapHandlerExpress(counted('posts', postsFeedHandler('json'), true)));
    app.get('/groups/:group/posts.xml', wrapHandlerExpress(counted('posts', postsFeedHandler('xml'), true)));
    app.get('/groups/:group/archive/:file', wrapHandlerExpress(counted('posts', archiveFeedHandler)));
    app.get('/groups/:group/comments/:post/comments.json', wrapHandlerExpress(counted('comments', commentsFeedHandler('json'))));
    app.get('/groups/:group/comments/:post/comments.xml', wrapHandlerExpress(counted('comments', commentsFeedHandler('xml'))));
    app.get('/groups/:group/comments/:post/:parent/comments.json', wrapHandlerExpress(counted('comments', commentsFeedHandler('json'))));
    app.get('/groups/:group/comments/:post/:parent/comments.xml', wrapHandlerExpress(counted('comments', commentsFeedHandler('xml'))));
    app.get('/groups/:group/submissions.json', wrapHandlerExpress(submissionsHandler('json')));
    app.get('/groups/:group/submissions.xml', wrapHandlerExpress(submissionsHandler('xml')));
    app.post('/groups/:group/comment', wrapHandlerExpress(commentHandler));
    app.get('/groups/:group/status/:guid', wrapHandlerExpress(statusHandler));
    app.get('/queue.json', wrapHandlerExpress(combinedQueueFeedHandler));
    app.get('/groups/:group/queue.json', wrapHandlerExpress(queueFeedHandler));
    app.post('/groups/:group/queue/approve/:guid', wrapHandlerExpress(approveActionHandler));
    app.post('/groups/:group/queue/reject/:guid', wrapHandlerExpress(rejectActionHandler));
    app.post('/groups/:group/queue/dismiss/:guid', wrapHandlerExpress(dismissActionHandler));

    // Admin routes
    app.get('/groups/:group/admin/items/:guid', wrapHandlerExpress(getItemHandler));
    app.put('/groups/:group/admin/items/:guid', wrapHandlerExpress(replaceItemHandler));
    app.delete('/groups/:group/admin/items/:guid', wrapHandlerExpress(deleteItemHandler));
    app.post('/groups/:group/admin/items/:guid/approve', wrapHandlerExpress(approveItemHandler));
    app.post('/groups/:group/admin/items/:guid/reject', wrapHandlerExpress(rejectItemHandler));
    app.post('/groups/:group/admin/items/:guid/dismiss', wrapHandlerExpress(dismissItemHandler));
    app.put('/groups/:group/admin/posts/:guid/commenting', wrapHandlerExpress(setCommentingHandler));
    app.get('/groups/:group/admin/:log', wrapHandlerExpress(listLogHandler));

    // Proxied feeds, with their comments and hub added; the rest of a proxy is below /comments/:feed
    app.get('/proxy/:feed.json', wrapHandlerExpress(counted('posts', proxyFeedHandler('json'), true)));
    app.get('/proxy/:feed.xml', wrapHandlerExpress(counted('posts', proxyFeedHandler('xml'), true)));

    // Comments (and mentions) for feeds hosted elsewhere, and proxies
    app.get('/comments/:feed/post/:file', wrapHandlerExpress(counted('comments', feedPostRepliesHandler)));
    app.get('/comments/:feed/comment/:file', wrapHandlerExpress(counted('comments', feedCommentRepliesHandler)));
    app.get('/comments/:feed/tos.:ext', wrapHandlerExpress(tosHandler));
    app.get('/comments/:feed/submissions.json', wrapHandlerExpress(submissionsHandler('json')));
    app.get('/comments/:feed/submissions.xml', wrapHandlerExpress(submissionsHandler('xml')));
    app.post('/comments/:feed/comment', wrapHandlerExpress(commentHandler));
    app.post('/comments/:feed/mention', wrapHandlerExpress(mentionHandler));
    app.get('/comments/:feed/status/:guid', wrapHandlerExpress(statusHandler));
    app.get('/comments/:feed/queue.json', wrapHandlerExpress(queueFeedHandler));
    app.post('/comments/:feed/queue/approve/:guid', wrapHandlerExpress(approveActionHandler));
    app.post('/comments/:feed/queue/reject/:guid', wrapHandlerExpress(rejectActionHandler));
    app.post('/comments/:feed/queue/dismiss/:guid', wrapHandlerExpress(dismissActionHandler));
    app.get('/comments/:feed/admin/items/:guid', wrapHandlerExpress(getItemHandler));
    app.put('/comments/:feed/admin/items/:guid', wrapHandlerExpress(replaceItemHandler));
    app.delete('/comments/:feed/admin/items/:guid', wrapHandlerExpress(deleteItemHandler));
    app.post('/comments/:feed/admin/items/:guid/approve', wrapHandlerExpress(approveItemHandler));
    app.post('/comments/:feed/admin/items/:guid/reject', wrapHandlerExpress(rejectItemHandler));
    app.post('/comments/:feed/admin/items/:guid/dismiss', wrapHandlerExpress(dismissItemHandler));
    app.get('/comments/:feed/admin/posts/:guid', wrapHandlerExpress(getFeedPostHandler));
    app.put('/comments/:feed/admin/posts/:guid/commenting', wrapHandlerExpress(setCommentingHandler));
    app.get('/comments/:feed/admin/:log', wrapHandlerExpress(listLogHandler));
    // The WebSub hub of the feed, if it has a websubToken, or is a proxy with add.websub
    app.post('/comments/:feed/websub', wrapHandlerExpress(hubHandler));
    app.get('/comments/:feed/websub', wrapHandlerExpress(hubGetHandler));
    app.post('/comments/:feed/websub/publish', wrapHandlerExpress(hubPublishHandler));

    finishHappyServerInit?.();
    return app;
}

export function startController(config: Config) {
    console.log('Starting rssmention');
    setConfig(config);
    startStatusCleanup();
    startRerating();
    startProxyPolling();
    startStats().catch(err => rootLog.error('Starting the stats failed: {0}', err?.message ?? String(err)));
    const app = createApp();
    app.listen(getConfig().port, '0.0.0.0', () => {
        console.log(`rssmention running on http://localhost:${config.port}, public URL ${config.baseUrl}`);
    });
}
