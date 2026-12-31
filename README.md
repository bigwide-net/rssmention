# rssmention

A server for discussion boards and feed comments, using *rssmention*: RSS or JSON Feed plus
[Webmention](https://www.w3.org/TR/webmention/). It hosts comments and mentions for blogs and other feeds,
and Subreddit- and Facebook-Groups-like discussion groups. Users post and comment by publishing an item in
their own feed (RSS or JSON Feed) and sending a webmention. PUPS servers implement rssmention too. It is described in [Feed Submissions](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Feed-Submissions.md)
and [Comment HTML](https://github.com/bigwide-net/RFCs/blob/main/HTML/Comment-HTML.md).
rssmention tells the people that the posts and comments it republishes answer or name, with
[Mentions](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Mentions.md). It archives the
posts of its groups, and finds posts in the archives of other feeds, with
[JSON Feed Archives](https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Archives.md)
in JSON Feed and [RFC 5005](https://www.rfc-editor.org/rfc/rfc5005) in RSS. Moderators work through a
moderation queue feed, with the buttons of
[Feed Actions](https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/Feed-Actions.md), and prove who
they are with [Identity Tokens](https://github.com/bigwide-net/RFCs/blob/main/Identity-and-Access/Identity-Tokens.md).
Its [WebSub](https://www.w3.org/TR/websub/) hub tells subscribed readers of new posts and comments at once.

## Running

```
npm install
cp rssmention.example.json5 rssmention.json5   # edit baseUrl, groups / feedComments, adminToken
cp .env.example .env
npm start
npm test
```

| Variable | Meaning |
|---|---|
| `RSSMENTION_CONFIG` | config file (default `./rssmention.json5`) |
| `RSSMENTION_VAR` | data directory (default `./var`) |
| `RSSMENTION_PORT`, `RSSMENTION_BASE_URL` | override `port` and `baseUrl` from the config |
| `OPENROUTER_API_KEY` | API key for the moderation model (`moderation.mode: "ai"`) |
| `OPENROUTER_URL` | another OpenAI-compatible chat completions endpoint (default `https://openrouter.ai/api/v1/chat/completions`) |
| `RSSMENTION_ALLOW_PRIVATE_TARGETS` | `true` allows fetching sources on private addresses (development only) |
| `LIMITS_*` | rate limits, see `lib/limits.middleware.ts` |
| `HAPPY_SECRET` | secret for the `/happy` health endpoints |
| `RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET` | creates the [dashboard](#dashboard)'s first passkey, once (at least 16 characters) |
| `RSSMENTION_DASHBOARD_RECOVERY_SECRET` | set only to replace the dashboard's lost passkeys; each value works once |

### Deploying

`bin/rssmention-control.sh install` builds rssmention, checks the config and installs it as a systemd
service on a server over SSH. Copy `deploy.example.json5` to `deploy.json5` and fill in the
host, directories, config file and secret files. The forums' avatars, banners, home pages and about.md files and the groups'
icons are uploaded with the config; they must be below its directory. `restart`, `status` and `logs` control the running
service.

## Groups and feed comments

The config has two kinds of targets:

- **Discussion groups** (`groups`): the group has its own posts feed. Anyone can post, and comment on
  posts. With `submissionRules: { posts: { restricted: true } }`, only the group's moderators (and the
  global ones) may post, e.g. for announcements; others get `400`, and comments stay open to everybody. The
  posts policy then announces `restricted: true` and `requireSocialSpec: true` ([Feed Submissions restricted
  submissions](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Feed-Submissions.md#restricted-submissions)).
  The posts feed then takes an optional read token (`WWW-Authenticate: Bearer identity="optional"`):
  with one, the posts policy is there only if the token's domain may post, and `Authentication-Info:
  identity="<domain>"` confirms for whom the answer is, so readers can tell whether the user can post (Downread finds out when the user signs in on the forum's profile).
  With `submissionRules: { posts: false }`, the group accepts no posts at all.
  `comments.commentLimit` (default 1000) limits the comments per post, on all levels. Every post stays
  in an [archive](#archives) forever. `icon` (optional) names an image file, relative to the config file
  (`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif` or `svg`, square). It is served at
  `/groups/<group>/icon.<ext>` and is the icon of the group's feeds (JSON Feed `icon` and `favicon`, RSS
  `<image>`), its posts feed, comment feeds and moderation queue. Without it, they have the avatar of the
  group's [forum](#forums), if it has one. `baseUrl` (optional) puts the group's URLs on a host of its own,
  see [below](#a-groups-own-host).
- **Comments for a feed** (`feedComments`): the posts live in a feed published elsewhere, for example a
  existing blog.
  rssmention hosts the replies to its posts. `feeds` lists the feed's URLs, e.g. its RSS and its JSON
  version; all of them count as the same feed. Replies target `<feed URL>#<post guid>`. rssmention
  fetches the feed to check that the post exists and that it does not have `allowComments: false`
  (`rm:commenting`, `_commenting`). It follows the feed's pagination and archives to find older posts:
  `next_url` and JSON Feed Archives' `_archive.archive_url` in JSON Feed, `<atom:link rel="next">` and RFC 5005's
  `<atom:link rel="prev-archive">` in RSS. A reply may also target a post by its address in an archive of
  the feed, `<archive URL>#<post guid>`: the archive must be on the feed's host and name the feed as its
  feed file (JSON Feed Archives: `_archive.updates_url`, RFC 5005: `<atom:link rel="current">`).

<a id="a-groups-own-host"></a>**A group's own host.** With `baseUrl: "https://forum.example.com"`, all URLs of a group are built from it instead
of the global `baseUrl`: its feeds, archives, comment feeds, endpoints and moderation queue, e.g.
`https://forum.example.com/groups/<group>/posts.json`. Use the host of the group's [forum](#forums), so that its
feeds have the forum's address. The host must reach this service, and counts as one of its own (no sources of posts
and comments there, no hub callbacks). The [WebSub hub](#websub) stays at the global `baseUrl`. The group also stays
available below the global `baseUrl`, so a group can get a `baseUrl` later: feeds there name the new URLs, replies
to the old ones are accepted, and identity tokens may be for either origin. Only WebSub subscriptions to the old
feed URLs end; readers subscribe again when they see the feed's new `self` link.

In both sections, the entry `default` is not a group or feed, but a template for all others: each entry is
merged on top of it, objects key by key (`submissionRules.general`, `moderation`, …), while arrays
(`moderators`, `feeds`) and all other values are replaced. Put what the groups or feeds share there,
e.g. the rules, the moderation settings or the admin token, and only what differs in the entries.
Unknown keys are rejected, in the template too.

A feed accepts two kinds of replies, each at its own endpoint. Each can be enabled separately:

- **Comments** (`submissionRules.comments`, enabled by default, `false` disables them), sent to
  `/comments/<feed>/comment`, are written to be published on this site, usually by a client that keeps an
  author feed only for commenting. They follow the comment rules and are republished in full. For feeds,
  `requireSocialSpec` defaults to `true` and `title` to `none`. `comments.commentLimit` (default 1000)
  limits the comments per post, on all levels.
- **Mentions** (`submissionRules.mentions: true`, disabled by default), sent to `/comments/<feed>/mention`,
  notify the feed that one of its posts is mentioned by a post in another feed, typically the author's
  main feed. They have no rules and are not republished in full, only as a link: title, link, author and
  date. A mention needs a link (`link` / `url`) on the host of its feed, and must either have `inReplyTo`
  set to the target, or contain the post's URL (as a link or plain text). Mentions can only refer to
  posts, not to comments, and nobody can reply to them. They can always be updated and deleted by
  re-sending the webmention, like webmentions in general. A mention that no longer refers to the post is
  deleted.

  Mentions are the post's shares in the sense of [Sharing and Linking](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Sharing-and-Linking.md#share-counts)
  (sharing posts that share, quote or link it): the comment feed of the post carries their number as
  `"_shares": { "count": 3 }` (`<rm:shares count="3"/>` in RSS). A post takes at most 100 mentions. When it
  reaches 100, it shows `"100+"` for good, even if mentions are deleted later, and further mentions are
  rejected with `mention-limit`.

The endpoint decides what a submission is. A reply sent as a comment that breaks the comment rules is
rejected, even if it would be a valid mention. A source stays at the endpoint it was first sent to:
sending it to the other one is rejected with `400`.

To use rssmention for the comments of a feed, the feed's publisher:

1. copies the `submissions` element from `/comments/<feed>/submissions.(json|xml)` into the feed. Its
   `url` is the comment endpoint. If the feed accepts mentions, it also declares the mention endpoint
   of its posts ([Mentions, In the feed](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Mentions.md#in-the-feed)):
   `"_mentions": { "about": "https://github.com/bigwide-net/RFCs/blob/main/Interactions/Mentions.md", "url": "https://rm.example/comments/<feed>/mention" }`
   in JSON Feed, `<atom:link rel="https://bigwide.net/ns/mention" href="https://rm.example/comments/<feed>/mention"/>`
   in RSS, so that senders of shares and replies find it in the feed. In RSS it may also add
   `<atom:link rel="webmention" href="https://rm.example/comments/<feed>/mention"/>` (or the webmention link
   of its pages), so that generic webmention senders find it;
2. links the replies of each post in `source:comments` (JSON: `_source.comments.feedUrl`) as
   `/comments/<feed>/post/<post guid>.(json|xml)`, with the guid percent-encoded. The URL can be built
   without asking rssmention; the feed is empty before the first reply;
3. optionally closes posts with `allowComments: false` (`rm:commenting`, `_commenting`);
4. optionally uses rssmention as the feed's [WebSub hub](#websub): with a `websubToken` in the entry, it
   names `/comments/<feed>/websub` in the feed and calls `/comments/<feed>/websub/publish` after changes.

rssmention republishes comments in full (`republish: "full"`) and mentions as a link (`republish: "link"`
in the mentions policy). Feed Submissions also defines `summary` (an abstract with a link) and `no` (submissions go
to the owner only), but rssmention doesn't implement them.

### Proxies

A feed whose publisher can't add the `submissions` element, the replies links or a WebSub hub, e.g. because a
CMS writes it, can get them from a proxy: rssmention fetches the feed and serves it with its comments and hub
added. Readers subscribe to the proxy, `/proxy/<id>.(json|xml)`, instead of the original feed.

To move the readers of an existing feed to the proxy, make the feed's public URL redirect permanently (`301`
or `308`) to the proxy URL, and serve the original at another URL that is only the proxy's `source`. Readers
then update their subscription, and the proxy doesn't fetch its own redirect.

```json5
proxy: {
    news: {
        name: "News",
        adminToken: "…",
        // moderation: { mode: "manual" },  // as for feedComments, see below
        // moderators: ["news.example"],
        source: { rss: "https://news.example/rss.xml", json: "https://news.example/feed.json" }, // or one URL
        // websubToken: "…",  // the publisher calls /comments/news/websub/publish after changes; else:
        // pollMinutes: 5,    // the source is polled every 5 minutes
        // add: { websub: true, comments: true, reactions: true, shares: true },
        // baseUrl: "https://comments.news.example", // optional: the proxy's URLs on a host of its own
    },
},
```

A proxy entry takes every key of a `feedComments` entry (`name`, `adminToken`, `submissionRules`,
`moderation`, `moderators`, `tos`, `socialSpec`, …) and is configured completely in `proxy`: it needs no
`feedComments` entry of its own, and the `default` of `proxy` is its template. Instead of `feeds`, it has
`source`: a feed URL (JSON Feed if its path ends with `.json`, else RSS), or `{rss, json}` with the URL of
each format. Each source is served at `/proxy/<id>.xml` (RSS) or `/proxy/<id>.json`, in its own format.

The proxy's comments work like those of any `feedComments` feed, with the same endpoints below
`/comments/<id>` (comment and mention endpoints, replies feeds, moderation queue, hub, admin). So a proxy id
can't also be a `feedComments` id.

**A host of its own.** With `baseUrl` (also in `feedComments` entries), all URLs of the entry are built from it
instead of the global `baseUrl`: with `baseUrl: "https://comments.news.example"`, the feeds are
`https://comments.news.example/proxy/news.(json|xml)`, and the comment endpoints, replies feeds, hub and queue
are below `https://comments.news.example/comments/news/`. The host must reach this service, e.g. as another
hostname of the same reverse proxy or Cloudflare tunnel; rssmention answers every path on every host it gets.
It counts as one of the server's own hosts: no sources of comments and mentions there, no hub callbacks, and
identity tokens for the entry's moderation queue are for its origin.
The proxy URLs are the feed's URLs: replies target `<proxy URL>#<post guid>`, and their `inReplyTo` names
them. Replies to the source URLs, and to its archives, are accepted too. rssmention checks posts at the source.

The proxy changes only what `add` enables (all by default), and replaces elements of the same kind in the
source. The rest of the feed stays as it is written, in RSS down to entities and CDATA:

- `websub`: the hub `/comments/<id>/websub` and the proxy URL as the feed's self link, replacing the source's
  (JSON Feed `hubs` and `feed_url`, RSS `<atom:link rel="hub">` and `rel="self"`, the `Link` header). Without
  it, or while the hubs are off (`websub: false`), the source's stay.
- `comments`: each post's replies feed with its comment count, `_source.comments` (`feedUrl`, `count`, `total`)
  and `<source:comments count feedUrl>`, and `allowComments: false` for posts that the admin closed.
- `reactions` and `shares`: each post's [reaction](#reactions) counts (`_reactions`, `<rm:reaction>`) and share
  count (`_shares`, `<rm:shares>`), with `submissionRules.reactions` and `submissionRules.mentions`.

With any of `comments`, `reactions` and `shares`, the feed also gets the `submissions` element, which tells
readers where comments, reactions and mentions go. If the feed takes mentions, it also declares the mention
endpoint of its posts (Mentions "In the feed"): `_mentions` in JSON Feed, `<atom:link rel="https://bigwide.net/ns/mention">`
in RSS, replacing the source's. Senders that notify the author of a shared or answered post find it there, so the
source's domain needs no `host-meta.json`. RSS also gets `<atom:link rel="webmention">` to the mention endpoint,
unless the source has a webmention link already.

A proxy reads its source for readers at most once a minute, and answers `502` if it can't be read or isn't a
feed of its format. Its [hub](#websub) learns of changes in the feed from the publisher's call with
`websubToken`, or, without, by fetching the source every `pollMinutes` (default 5) while the feed has
subscribers. A new comment, reaction or mention changes the counts, and so the proxy's feed too.

#### Restricted proxies

With `restricted`, only some domains can read the proxied feed and its comments:

```json5
proxy: {
    members: {
        name: "Members' News",
        adminToken: "…",
        source: "https://cms.internal.example/k3y9x/feed.json",
        restricted: {
            domains: ["alice.example.com", "bob.example.net"], // these have access, and
            checkUrl: "http://checker.example.com/isAllowed?domain={profile}&feed={feedName}&proxy={proxyName}&secret=supersecretcode", // those it allows
            cacheMinutes: 5, // how long an answer of checkUrl is cached: 1 (default) to 1440
        },
    },
},
```

A domain has access if it is in `domains`, or if `checkUrl` allows it. One of the two is enough, in the config as well.
Domains match exactly: `example.com` doesn't include `www.example.com`. The entry's moderators have no access to the
feeds unless they are listed too, but they can always read the moderation queue. `restricted: false` overrides a
template (`proxy.default`).

**The checker.** For a domain that isn't in `domains`, rssmention sends a `GET` to `checkUrl`, after replacing these
placeholders with URL-encoded values:

| Placeholder | |
|---|---|
| `{profile}` | the domain that wants access, e.g. `alice.example.com` (required) |
| `{feedName}` | the entry's `name`, e.g. `Members' News` |
| `{proxyName}` | the entry's id, e.g. `members` |

A `2xx` status allows the domain, a `4xx` doesn't. Both are cached for `cacheMinutes`, in memory, so a domain that loses
access can read the feed until then. Anything else (another status, redirects included, or no answer within 5 seconds)
is an error: readers get `503`, nobody is let in, and the next request asks again. The checker may be on a private
address. Its URL is hidden on the dashboard and never logged, as it may contain a secret.

**Reading.** `/proxy/<id>.(json|xml)` and the replies feeds below `/comments/<id>` need an [Identity Tokens](https://github.com/bigwide-net/RFCs/blob/main/Identity-and-Access/Identity-Tokens.md)
identity token, normally a read token: a feed reader that supports them offers to subscribe as the user's domain. Without a valid token,
the answer is `401` (`WWW-Authenticate: Bearer identity="required"`), and `403` for a domain without access.

**Commenting.** Comments, reactions and mentions are accepted from domains with access only; others fail with the code
`restricted`, or with `access-check-failed` if the checker gave no answer. The domain is the host of the source, so
comments always need the `socialspec` account (`requireSocialSpec`). With `allowDelete`, authors who lost access can still delete their comments.

As [Restricted Feeds](https://github.com/bigwide-net/RFCs/blob/main/Identity-and-Access/Restricted-Feeds.md) requires of restricted feeds, there is no WebSub hub
(`add.websub` is `false`, and the source's hubs are removed), and rssmention sends no [mentions](#mentions-sent) for the comments.

**What stays public:** the source, if others can reach it (keep its URL secret or its server private; rssmention doesn't
show the URL, but links inside the source, e.g. to its archives, stay as they are), images and other media, the `submissions` element with the comment rules, the
terms of service, and the status page of a submission for those who know its URL. Comments are also in their authors'
own feeds, unless they are [encrypted](#encrypted-submissions).

### Reactions

Groups and feeds can take emoji reactions to posts and comments
([Reactions](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Feed-Submissions.md#reactions)): `submissionRules:
{ reactions: "👍❤️😂" }` lists the allowed emoji, at most 20, in the order readers offer them. Each grapheme
cluster is one reaction, so ❤️ and 👨‍👩‍👧 count as one; whitespace and repeats are ignored. `reactions: false` or
`""` turns them off again, e.g. for one entry of a template. The feeds announce the policy as
`_submissions.policies.reactions` (RSS: `<rm:policies type="reactions">👍❤️😂</rm:policies>`).

- **Sending.** A reaction is a comment whose visible text is one allowed emoji, sent to the comment
  endpoint like any comment. A reply without visible text (no content, or only an image) removes the
  account's reaction. With reactions, comments need at least 2 characters: `minLength` of comments is
  raised to 2 if it is lower. A reply with one other character fails with `reaction-not-allowed`.
- **Accounts.** A reaction always needs the socialspec account on the author feed's host, even if comments
  don't. The account is the author: it has one reaction per post or comment, and a new one replaces the old,
  whatever feed of the host it comes from. ❤ and ❤️ are the same reaction, and so are 👍 and 👍🏽: the
  reaction counts under the spelling of the policy.
- **Not like comments.** Reactions are never moderated, republished or counted as comments, and send no
  mentions. `commentLimit` and `maxDepth` don't apply, so with reactions they are checked only after
  fetching the source: a comment that breaks them fails on the status page, not with `400`. Changing and
  removing reactions doesn't depend on `allowEdit` and `allowDelete`. Posts with `allowComments: false` take no
  reactions, and keep their counts. A feed with `comments: false` can still take reactions.
- **Deletes.** Re-sending the webmention of the item that set the account's reaction, after it is gone (`410`,
  or removed from its feed), removes the reaction; for older items of the account, it changes nothing. If the
  item is edited into a longer text, it becomes a comment, and its reaction is removed. A published comment
  stays a comment, even if edited to one emoji. Deleting a post or comment deletes its reactions.
- **Status.** A counted reaction has the status `success` with `reaction` (the emoji, spelled as in the
  policy) and no `pubUrl`; a removal has `deleted`.
- **Counts.** Every post and comment with reactions has `_reactions`, e.g. `{"👍": 3, "❤️": 1}`, in the order
  of the policy, then emoji the policy no longer lists (RSS: `<rm:reaction emoji="👍" count="3"/>`). Posts of
  `feedComments` live in another feed, so their counts are on their comment feed
  (`/comments/<feed>/post/<guid>.json`), as `_reactions` of the feed (RSS: in the channel). Feeds never say
  who reacted.

## Forums

With `forums` in the config, rssmention presents groups as the boards of forums, each on a host of its own:

```json5
forums: [
    {
        host: "forum.twowavesandadot.blog", // the host name it is served on
        name: "Two Waves Forum",
        description: "Discussions about RSS, podcasts and open social networks", // optional
        avatar: "forum/avatar.png",   // optional: a square image, at least 400 × 400 pixels
        banner: "forum/banner.jpg",   // optional: a wide image, 5:1, at least 2500 × 500 pixels
        homepage: "forum/index.md",   // optional: Markdown
        about: "forum/about.md",      // optional: the site's profile (AboutSpec), served at /.well-known/about.md
        // the boards in their order (default: all groups, in config order): group ids, groups with a shorter
        // title for the forum, and feeds on other servers
        groups: ["twowaves", { url: "https://blog.example/feed.json", title: "The Blog" }, { group: "announcements", title: "Announcements" }],
        // optional: the places visitors should find, shown below the summary: the profile of another domain
        // ({profile, title?}: the title is a label in front of the domain) or a web page ({url, title?})
        links: [{ profile: "twowavesandadot.blog", title: "Run by" }, { url: "https://twowavesandadot.blog/rules.html", title: "Rules" }],
    },
],
```

Each forum's host must reach this service, e.g. as another hostname of the same reverse proxy or Cloudflare
tunnel. A request's host picks the forum. `host: "*"` answers all hosts no other forum has, e.g.
`localhost` when testing. A group may be on several forums.

**Shorter titles.** A group's name, e.g. "Two Waves Announcements", makes sense for the feed on its own. On the
forum, `{group, title}` gives it a shorter one, e.g. "Announcements": host-meta.json lists the group's feed and
its moderation queue ("Announcements: moderation queue") with it, while the feeds keep the group's name. Readers
like Downread show the short title where the feed appears as part of the forum, e.g. on its profile.

**Feeds on other servers** are boards too: an entry `{url, title}` in `groups`, at the position where it
appears. rssmention lists it in host-meta.json without fetching it, so the title is required. The link's type
comes from `format` (`json`, `rss` or `atom`), else from the URL (`.json`: JSON Feed, otherwise RSS).
`posting` (`open` or `restricted`) announces a group elsewhere that takes posts by submissions.
rssmention-ui shows only JSON Feeds, and only if their server allows CORS. The files are relative to the config file, and
are read at startup. On each forum's host, rssmention serves:

- `/.well-known/host-meta.json` ([RFC 6415](https://www.rfc-editor.org/rfc/rfc6415), JSON form): the forum
  in the [site properties](https://github.com/bigwide-net/RFCs/blob/main/Identity-and-Access/Site-Profiles.md#site-properties)
  of Site Profiles (the profile type `https://bigwide.net/ns/profile-type`: `forum`, `…/title`, `…/summary`, `…/avatar`, `…/banner`), and its boards in their order, with the
  link relation `https://bigwide.net/ns/feed` of
  [Site Profiles](https://github.com/bigwide-net/RFCs/blob/main/Identity-and-Access/Site-Profiles.md#feeds):
  the JSON Feeds of its groups' posts, with the group's name as the title, and the feeds on other servers. Groups that accept posts say so with the link properties
  `https://bigwide.net/ns/posting` (`open`, or `restricted` for groups where only the moderators post) and
  `https://bigwide.net/ns/posting-via` (`feed-submissions`) of
  [Feed Submissions](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Feed-Submissions.md#announcing-in-host-metajson).
  After them, for moderators, the groups' [moderation queues](#moderation)
  ("<group>: moderation queue") and the combined queue ("All moderation queues"), each with
  `"properties": {"https://bigwide.net/ns/access": "restricted"}` as
  [Restricted Feeds](https://github.com/bigwide-net/RFCs/blob/main/Identity-and-Access/Restricted-Feeds.md#announcing-a-feed)
  announces feeds that need an identity token: readers offer to subscribe as the user, and pages for
  visitors (rssmention-ui, webpup) leave them out. The home page is linked as a PUPS
  [page](https://github.com/bigwide-net/RFCs/blob/main/PUPS/PUPS.md#pages) with
  `https://bigwide.net/ns/webpup-homepage`. Last, the forum's `links`, as Site Profiles
  [links](https://github.com/bigwide-net/RFCs/blob/main/Identity-and-Access/Site-Profiles.md#links):
  `https://bigwide.net/ns/profile-link` (`https://<domain>/`) and `https://bigwide.net/ns/web-link`, with the
  title as the label (`titles.default`). A web page and a profile may share a domain, e.g. a profile link to
  `example.com` and a web link to `https://example.com/`.
  At the end, the forum's [backup files](#a-forums-backup) (`https://bigwide.net/ns/backup`).
- `/index.md`: the home page, if configured.
- `/.well-known/about.md`: the site's profile ([AboutSpec](https://aboutspec.org)), if configured (`about`).
- `/icon.<ext>`: the avatar, with the extension of its file (`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif` or `svg`).
- `/banner.<ext>`: the banner, likewise.

The feeds stay at `baseUrl`; only these files are on the forum's host, unless its groups have the forum's host as their
own [`baseUrl`](#a-groups-own-host).

<a id="a-forums-backup"></a>
**A backup of the domain.** If you ever lose the forum's domain, a backup file leads its readers to the new one
([Site Profiles](https://github.com/bigwide-net/RFCs/blob/main/Identity-and-Access/Site-Profiles.md#moving-to-another-domain)).
Put this file on a host that doesn't depend on the domain, e.g. GitHub Pages:

```json
{
  "subject": "https://forum.example.com/",
  "links": [{ "rel": "https://bigwide.net/ns/primary", "href": "https://forum.example.com/" }]
}
```

and name its https URL in the forum's config, or an array of several:

```json5
{ host: "forum.example.com", name: "Example Forum", backup: "https://example.github.io/forum-backup.json" },
```

Readers remember the URL once they have seen it in `host-meta.json`, so set it up while the domain works. After a
loss, change `href` in the file to the new domain, whose `host-meta.json` must link the old one as
`https://bigwide.net/ns/former-profile`. rssmention can't add that link yet. Whoever can change the file can
offer your readers another domain, so protect it like the forum itself.

**The web interface.** [rssmention-ui](rssmention-ui/README.md), in `rssmention-ui/`, is a single-page website
that shows a forum from its `host-meta.json`: the boards, their posts and archives, and each post's comment
tree, with the addresses to reply to. With `ui` in the config, rssmention serves it on every forum's host:

```json5
ui: "rssmention-ui/dist", // a build of rssmention-ui (cd rssmention-ui && npm run build), relative to the config file
forums: [
    { host: "forum.twowavesandadot.blog", name: "Two Waves Forum", theme: "rssmention-ui/themes/paper.css" },
],
```

- `/`, `/index.html` and `/p/*`: the page (`/p/*` are its URLs, e.g. `/p/board/twowaves/post/<guid>`).
- `/rssmention-ui.js`, `/rssmention-ui.css`: its script and styles.
- `/theme.css`: the forum's `theme`, a CSS file relative to the config (empty without one). rssmention-ui
  comes with themes in `rssmention-ui/themes/`, see its [README](rssmention-ui/themes/README.md).
- `/rssmention-ui-config.json`: its settings (no theme selector).

The files are read at startup. `bin/rssmention-control.sh install` builds rssmention-ui if `ui` is this
repository's `rssmention-ui/dist`, and uploads it and the themes with the config. Without `ui`, any client
that reads `host-meta.json`, such as webpup, shows the forum.

**The request's host.** Behind Cloudflare (requests with a `CF-Ray` header), rssmention uses the `Host`
header, which Cloudflare passes on from the visitor, and the scheme of `CF-Visitor`. It ignores
`X-Forwarded-Host` there: a visitor could send one, and Cloudflare would then cache one forum's files under
another's address. So don't let Cloudflare override the `Host` header (an Origin Rule). Behind other reverse
proxies, `X-Forwarded-Host` and `X-Forwarded-Proto` count, else `Host` and the connection's scheme.

```json
{
  "properties": {
    "https://bigwide.net/ns/title": "Two Waves Forum",
    "https://bigwide.net/ns/summary": "Discussions about RSS, podcasts and open social networks",
    "https://bigwide.net/ns/avatar": "https://forum.twowavesandadot.blog/icon.png"
  },
  "links": [
    { "rel": "https://bigwide.net/ns/feed", "type": "application/feed+json",
      "href": "https://rssmention.twowavesandadot.blog/groups/twowaves/posts.json", "titles": { "default": "Two Waves RSS Discussion" } },
    …
    { "rel": "https://bigwide.net/ns/pages", "type": "text/markdown", "href": "https://forum.twowavesandadot.blog/index.md",
      "properties": { "https://bigwide.net/ns/webpup-homepage": "true" } }
  ]
}
```

## Moderation

Each group and feed has its own `moderation` (see `rssmention.example.json5`). It applies to posts,
comments and mentions alike:

- `mode: "auto"` (the default): everything that passes the rules is published at once. No AI is involved.
- `mode: "manual"`: everything waits in the moderation queue until a moderator approves or rejects it.
  No AI is involved.
- `mode: "ai"`: a language model (`model`, any OpenRouter model id, default `openai/gpt-5.4-nano`) rates how
  likely the submission is acceptable, from 0 to 1, against general rules (spam, scams, illegal and
  adult content, harassment, personal data, …) and the space's own `criteria`. Above `autoApproveAbove`
  (default 0.9) it is published at once; everything else waits in the queue, with the rating for the
  moderators. If the model can't be asked (no `OPENROUTER_API_KEY`, network or API error, no usable
  answer) or the space's `dailyTokens` (thousands of tokens per UTC day, default 500) are used up, the
  submission waits too. Failures that may pass (network, timeouts, HTTP 429 or 5xx, e.g. an overloaded
  provider) are asked again twice at once; with `fallbackModels` (default `["deepseek/deepseek-v4.1-flash-1017"]`),
  the next of them is asked instead, after any failure. What still waits without a rating is processed again every 10
  minutes, up to 6 times, so that the model can publish it later. The model never rejects anything on its own.
  [Encrypted submissions](#encrypted-submissions) aren't sent to the model, but wait for a moderator, unless the
  space has `encrypted: true`.

In every mode, what a moderator of the space submits (the author feed is on a moderator's domain, as for
restricted posts) is published at once, without a rating and without review.

With `review: true` (modes `auto` and `ai`; default `false`), what is published without a moderator appears
in the queue as well, for moderators who want to have a look: with the rating, if any, and a link to the
published item. **Accept** keeps it; **Reject** (with an optional reason, asked in a dialog) deletes it from the site, with
all replies to it, and its author learns the reason on the status page (`moderation-rejected`). An edit
replaces the entry; deleting the item drops it.

A waiting submission has the Feed Submissions status `pending`. A moderator's approval publishes it (status
`success`, and mentions are sent then); a rejection makes it fail with `moderation-rejected` and
the moderator's reason, if any. Rejected submissions go to the failed logs. Re-sending a waiting source
replaces the waiting version; if the source answers 410, or the item is no longer in the feed, it is
withdrawn (status `deleted`). A 404 or any other error leaves it waiting. An edit of a published item (with `allowEdit`) is moderated like a new
submission; the published version stays until the edit is approved. A change of nothing but
`notifyReplies` is never moderated. A version that is published (auto-approved) while an earlier one waits
replaces it. Deleting a post also removes the waiting replies to it. A queue holds at most 500 entries, and
at most 20 waiting submissions from the same host; more fail with `moderation-queue-full`. Entries for
review make room for waiting submissions: the oldest are dropped.

**Moderators** are people with their own domain, e.g. a PUPS server: `moderators` in a group or feed lists
those who moderate it, and the top-level `moderators` those who moderate everything. Entries are domains,
written `tim.example.com`, `@tim.example.com` or `https://tim.example.com/`.

**The moderation queue** is a JSON Feed at `…/queue.json` (`/groups/<group>/queue.json`,
`/comments/<feed>/queue.json`) with the waiting submissions and the entries for review, newest first.
Only moderators can read it: it
needs an identity token (`Authorization: Bearer <token>`, a read token or an action token) whose
domain is one of the space's or the global moderators. Without one, the answer is `401` with
`WWW-Authenticate: Bearer realm="…", identity="required"`; other domains get `403`. Each item shows the
submission, a small line with where it comes from and the rating, and feed actions: **Approve**, and
**Reject**, which asks for an optional reason in a dialog (**Accept** and **Reject** for entries for review). The buttons need an action token (`identity: true`); read tokens get `403`
(`insufficient_scope`), and each action token is good for one request. Readers without Feed Actions see a short
note instead (`class="without-extension-actions"`). The tokens are checked as Identity Tokens says: `aud` must be
the origin of `baseUrl` (of the entry's own, if it has one; groups accept both), and the signing key is found through the domain's `host-meta.json`: its link
with the relation `https://bigwide.net/ns/identity-keys` leads to the JWK Set and names the issuer. The
domain needs no PUPS server for that. The admin token works as well, with the
admin endpoints below.

**The combined queue** at `/queue.json` (below `baseUrl`, not below a space) has the entries of all
groups and feeds that the reader moderates, newest first, each naming its group or feed; a global
moderator sees everything. Its buttons go to the queues of the spaces, so it works with the same tokens.
Domains that moderate nothing get `403`.

Posts and comments never carry actions: `_actions` of submitted items is ignored, and elements with the
class `without-extension-actions` (Feed Actions' fallbacks) are removed from their HTML, with their content,
without rejecting the submission. Comments and mentions are republished without any text about what
they answer: `inReplyTo` alone says that.

## Mentions sent

rssmention publishes the posts and comments it republishes, so it notifies the people they share, quote,
link, answer or name, with a [mention](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Mentions.md) (a webmention) to the
endpoint that their domain names in `https://<host>/.well-known/host-meta.json` (link relation
`https://bigwide.net/ns/mention`). The authors of submissions don't send them.

- **Cards** ([Sharing and Linking](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Sharing-and-Linking.md#notifying-the-author),
  with `allowCards`): the author of the post of every share, quote and link card with an item address
  (`data-feed-href` of its `u-url` link) gets a mention with that address as `target`. rssmention reads the
  item's feed: if it declares a mention endpoint (`_mentions`, or `atom:link rel="https://bigwide.net/ns/mention"`
  in RSS), the mention goes there. Otherwise it goes to the endpoint of the author's domain: the card's
  `data-socialspec`, else the item's own account, else the feed's if the feed has no `submissions`. Cards
  without an item address notify no one: rssmention sends no classic webmentions to pages.
- **Replies**: the author of the answered post or comment, i.e. its socialspec account, gets a reply
  mention with the answered item as `target`, unless that item has `notifyReplies: false`. For a post of
  a feed hosted elsewhere, that is the post's own account; if it has none, the feed's account, or, since a
  feed that uses rssmention announces `submissions`, the `socialSpec` of its `feedComments` entry.
- **Handles**: every `@host` handle in the title or text gets a mention by name, with `https://<host>/` as
  `target`. Text in `code` and `pre` doesn't count, nor do e-mail and fediverse addresses.
- Never the item's own author, each domain once, and at most 20 per item. A domain that is shared or quoted
  and also answered or named gets one mention: a share or quote, else a link, else a reply, else a mention by name. The `source` is the
  republished item: its feed's JSON URL plus `#guid`, for a group post its archive plus `#guid`.
- Each account is notified at most once per item, so that rssmention can't be used to send mentions
  repeatedly. An edit (also by the admin) notifies only accounts the item hasn't notified before, and the
  limit of 20 counts all versions together. Deletes notify no one.
- Mentions are sent after publishing (for submissions that waited in the moderation queue: after the
  approval), without delaying it. Failed deliveries are not retried. Discovery
  results are cached for an hour (as long as `host-meta.json`'s `max-age`, at most a day).
- `sendMentions: false` in the config turns this off.

## WebSub

rssmention is a [WebSub](https://www.w3.org/TR/websub/) hub, like PUPS' hub, so readers learn of new posts
and comments at once instead of polling. It has a hub for the groups, and one for each feed of
`feedComments` whose publisher wants it:

- **Groups**: `<baseUrl>/websub`. Its topics are the posts feeds, `/groups/<group>/posts.json` and
  `posts.xml`: not the archives, not the comment feeds. A new comment changes its post's comment count, and
  so the posts feed. Posts feeds name the hub in `hubs` (JSON Feed), `<atom:link rel="hub">` (RSS) and the
  header `Link: <hub>; rel="hub", <feed>; rel="self"`.
- **Feeds published elsewhere**: `<baseUrl>/comments/<feed>/websub`, if the `feedComments` entry has a
  `websubToken` (at least 12 characters). Its topics are the entry's `feeds`. The feed names the hub
  itself, e.g. `"hubs": [{ "type": "WebSub", "url": "https://rm.example/comments/<feed>/websub" }]` in JSON
  Feed and `<atom:link rel="hub" href="https://rm.example/comments/<feed>/websub"/>` in RSS (with
  `<atom:link rel="self">`). After a change, the publisher calls
  `POST /comments/<feed>/websub/publish` with `Authorization: Bearer <websubToken>`, optionally naming
  the changed feed as `hub.url` (form-encoded, as in `hub.mode=publish&hub.url=…`) or `url` (JSON); without,
  all of the entry's feeds. The hub answers `202` and fetches the feeds that have subscribers from their
  configured URLs, with `Cache-Control: no-cache`, so a caller can't hand it content of its own:

  ```sh
  curl -X POST -H "Authorization: Bearer $TOKEN" https://rm.example/comments/tim/websub/publish
  ```
- **[Proxies](#proxies)**: `<baseUrl>/comments/<id>/websub`, unless `add: { websub: false }`. Its topics are the
  proxy URLs, which name the hub. With a `websubToken`, the publisher calls `/comments/<id>/websub/publish` as
  above; `hub.url` may name a proxy URL or its source. Without, the hub fetches the source every `pollMinutes`
  (default 5) while the feed has subscribers. It also sends the feed after a comment, reaction or mention
  changed its counts. The hub makes the feed from its source, fetched anew.
- **Subscribing**: a form-encoded `POST` to the hub with `hub.mode` (`subscribe` or `unsubscribe`),
  `hub.topic`, `hub.callback`, and optionally `hub.lease_seconds` and `hub.secret` (printable ASCII, under 200 bytes). The hub answers `202`
  and then verifies the intent at the callback, which must echo `hub.challenge`. Leases are from one hour
  to 10 days, 10 days by default. Callbacks must be http(s) URLs of another host, reached only at public
  addresses.
- **Distribution**: after a change, each subscriber gets the feed in a `POST`, with the `Link` header and,
  if it gave a secret, `X-Hub-Signature: sha256=<HMAC of the body>`. Changes are collected for two
  seconds, and a feed that is the same as at its last notification is not sent again. A subscriber that
  answers `410` is removed; other failures are not retried.
- **Limits**: at most `maxSubscribers` (1000) subscriptions over all feeds, and 5 per callback host and
  feed. Callbacks on `trustedDomains` and their subdomains are accepted beyond the total, so that the
  big cloud feed readers always get a slot, by default downread.com, feedly.com, inoreader.com,
  feedbin.com, newsblur.com, theoldreader.com and bazqux.com. A callback's domain can't be faked: the hub
  calls the callback, and it must echo a random challenge. A refused request gets `403` with
  `error: "subscriber_limit"` or `"too_many_subscriptions"`.

```json5
websub: { maxSubscribers: 1000, trustedDomains: ["feedly.com", "inoreader.com"] }, // or false: no hub
```

## Dashboard

With `dashboard` in the config, rssmention serves a web interface for a team on a host of its own:

```json5
dashboard: {
    url: "https://dashboard.twowavesandadot.blog", // http only for localhost
    // access: { teamDomain: "twowaves.cloudflareaccess.com", aud: "<AUD tag>" }, // sign-in with Cloudflare Access too
},
```

It shows:

- **Overview**: for each group, feed and proxy, the requests of its posts feed and of its comment feeds in the
  last hour and the last 24 hours, the comments published in that time, and the active WebSub subscriptions of
  its posts feeds. The posts feed of a group counts with its archives, that of a proxy is the proxied feed; a feed
  published elsewhere has none here. Only answered requests count. Comments are new published comments, not
  edits, reactions or mentions. The counters are kept per minute in `stats.json` and written once a minute.
  A proxy whose source failed the last time it was fetched (an error, an HTTP status other than 200, or no valid
  feed of its format) shows the error there, with the time of the last success. This is kept in memory: after a
  restart, it shows once the source is fetched again (by a reader, or by the hub's polling).
- **Configuration**: the settings as rssmention read them at startup, with the defaults and templates applied, and
  the addresses of each group and feed. Tokens are hidden.
  The page of a group or proxy also lists who reads its posts feed, by user agent, never by address:
  - **Recent fetchers**: the last `dashboard.recentFetchers` (default 1000, `0`: none) fetchers of the posts feed,
    each a combination of user agent and address, kept in memory only and lost on restart. They are shown by user
    agent, with the number of fetchers (addresses) and the last fetch.
  - **WebSub subscribers**: the user agents of the active subscriptions of its posts feeds, with the number of
    subscriptions and the last subscription or renewal. The hub stores the user agent of each subscription request
    with the subscription in `websub.json`; subscriptions from before this have none. Feeds of `feedComments` with a
    `websubToken` list their subscribers too.
- **People**: the members and their roles. Every member sees who is on the team; admins change it.
- **Account**: the member's name, passkeys and sessions.

The host must reach this service, like a forum's host, and serves nothing else: it can't be `baseUrl`'s, an entry's
`baseUrl`'s or a forum's. Sign-in works as in Masthead: with passkeys only, no passwords.

1. Set `RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET` (at least 16 characters; `dashboardBootstrapSecretFile` in
   `deploy.json5`) and restart. Open `/setup` on the dashboard's host, enter your name and the secret, and create a
   passkey: you are the first admin. `/setup` works only while there are no members.
2. Members sign in at `/login` with their passkeys. More passkeys, e.g. for another device, are added under
   **Account**; adding or removing one asks for a passkey again, so a stolen session can't add its own. A member's
   last way to sign in can't be removed.
3. **People.** Members are **Admins**, who manage the people, or **Viewers**, who see the overview and the
   configuration. An admin invites someone with a link that works once, for 7 days, and is shown only once: the
   admin sends it on a channel they trust, and whoever opens it first creates a passkey and is a member with the
   chosen role. On a member's page, admins change the role, make a *passkey link* for a member who lost their passkeys
   (it adds a passkey, the others stay), and remove the member, whose sessions end at once. Open links can be revoked.
   Every change asks for the admin's passkey again. The last admin can't be removed or made a viewer.
4. Lost all passkeys of every admin? Set `RSSMENTION_DASHBOARD_RECOVERY_SECRET` and open `/recover`: choose the admin;
   a new passkey replaces all of theirs, and their sessions end. Each value of the secret works once.

With `access`, [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) in front of the
dashboard's host signs members in by email too: rssmention checks the JWT that Access adds to each request
(`Cf-Access-Jwt-Assertion`) against the team's keys, the issuer and the application's AUD tag, and signs in the
member with that email. Admins add such members, and members' addresses, on the People page; removing an address
ends the sessions it started. A member who signs in with Access only has no passkey to confirm changes with: they make
their first one on their account page, which works only on a request that passed Access as them.

The dashboard of the first version had a single admin: its passkeys and sessions become the first member, an admin
named "Admin" (rename yourself under **Account**).

A session is a host-only cookie (`__Host-`, HttpOnly, SameSite=Lax) holding a random id, valid for 30 days; only its hash
is stored. Forms check their `Origin`, and after 5 failed sign-ins in 15 minutes, further attempts wait 1, 2, 4, …
minutes.

## Endpoints

`.json` serves JSON Feed and `.xml` serves RSS 2.0. Both have the same content.

Groups, below `/groups/<group>`:

| Method & path | |
|---|---|
| `GET /posts.(json\|xml)` | the group feed: the latest 50 posts |
| `GET /icon.<ext>` | the group's icon, if configured (`icon`) |
| `GET /archive/posts.<number>.(json\|xml)` | the archives of the posts, see [Archives](#archives) |
| `POST /comment` | webmention endpoint for posts and comments (`source`, `target`, and `source_key` if [encrypted](#encrypted-submissions); form-encoded or JSON) |
| `GET /comments/<post>/comments.(json\|xml)` | direct replies to a post |
| `GET /comments/<post>/<comment>/comments.(json\|xml)` | direct replies to a comment |

Feed comments, below `/comments/<feed>`:

| Method & path | |
|---|---|
| `GET /post/<post guid>.(json\|xml)[?show=comments\|mentions]` | comments and mentions of a post of the feed, by its own guid, oldest first. `show` filters; the default is both |
| `GET /comment/<comment>.(json\|xml)` | direct replies to a comment |
| `POST /comment` | webmention endpoint for comments (`source`, `target`, and `source_key` if [encrypted](#encrypted-submissions); form-encoded or JSON) |
| `POST /mention` | webmention endpoint for mentions, if the feed accepts them |
| `POST /websub` | the feed's [WebSub hub](#websub), if the entry has a `websubToken`, or is a proxy with the hub |
| `POST /websub/publish` | the publisher says that the feed changed (`Authorization: Bearer <websubToken>`, optional `hub.url`) |

[Proxies](#proxies) have these endpoints too, and serve their feed at `GET /proxy/<id>.(json|xml)`: the feed of
that format, with its comments and hub added. Those of [restricted proxies](#restricted-proxies) need an identity token.

Both:

| Method & path | |
|---|---|
| `GET /submissions.(json\|xml)` | the `submissions` element, for feeds to include |
| `GET /status/<guid>` | submission status: `waiting`, `pending` (in the moderation queue), `success`, `deleted` or `failure` (in memory, kept ≥ 1 hour; `pending` as long as the submission waits). `success` has `kind: "mention"` for mentions, and `reaction` (without `pubDate` and `pubUrl`) for [reactions](#reactions) |
| `GET /queue.json` | the moderation queue, for moderators with an identity token, see [Moderation](#moderation) |
| `POST /queue/(approve\|reject\|dismiss)/<guid>` | the feed actions of the queue (body `{id, action, values: {reason}}`), with an action token. `approve` and `reject` for waiting submissions, `dismiss` (Accept) and `reject` for entries for review. Answer `{actions}`; `404` if the entry is gone |

`GET /queue.json`, directly below `baseUrl`, is the [combined queue](#moderation) of all groups and feeds
that the reader moderates.

`POST /websub`, directly below `baseUrl`, is the [WebSub hub](#websub) of the groups' posts feeds.

On a [forum](#forums)'s host, `GET /.well-known/host-meta.json`, `GET /index.md` and `GET /icon.<ext>` describe
the forum.

Admin endpoints need the header `Authorization: Bearer <adminToken>`:

| Method & path | |
|---|---|
| `GET …/admin/submissions` | the moderation queue, with internal data |
| `GET …/admin/(failed\|published)[?archive=n]` | logs with internal data (`published`: groups only) |
| `GET …/admin/items/<guid>` | a published post, comment or mention, its post metadata, and failed replies |
| `PUT …/admin/items/<guid>` `{title?, text}` | replaces a post or comment; the author becomes "Admin" |
| `DELETE …/admin/items/<guid>` | deletes a post with all comments, a comment (one with replies leaves a stub), or a mention |
| `POST …/admin/items/<guid>/approve` | publishes a submission from the moderation queue |
| `POST …/admin/items/<guid>/reject` `{reason?}` | rejects a submission from the moderation queue, or removes a published item under review |
| `POST …/admin/items/<guid>/dismiss` | keeps a published item under review |
| `PUT …/admin/posts/<guid>/commenting` `{allowComments}` | enables or disables comments (for feeds: and mentions) on a post. For feeds, `<guid>` is the post's own guid |
| `GET /comments/<feed>/admin/posts/<guid>` | feeds: the metadata of a post, failed replies and failed mentions |

## Submitting

- **Source**: the feed with the user's item, written as `feed-url#guid` (JSON: `#id`). The fragment can be
  left out if the feed has only one item.
- **Target**:
  - a new post: the group feed (`…/posts.xml` or `…/posts.json`)
  - a comment on a post: the post's address. In a group, that is its archive plus `#post-guid`, as in
    the status page's `pubUrl`; the posts feed plus `#post-guid` works as well. For `feedComments`, it is
    the feed itself, `https://alice.example/feed.xml#post-42`, or an archive of it
  - a reply to a comment: the comments feed containing the comment plus `#comment-guid`
  - a mention (feeds only, sent to `/mention`): the feed plus `#post-guid`, like a comment on the post
- The item must have `source:inReplyTo` (RSS) or `_source.inReplyTo` (JSON) equal to the target (mentions
  may contain the post's URL instead). The `.xml` and `.json` URLs count as the same, and so do all URLs
  in `feeds`.
- If `requireSocialSpec` is set, the item or its feed must declare
  `<source:account service="socialspec">@host</source:account>` (JSON: `_source.accounts.socialspec`). The
  host must be the source feed's host name. When `requireSocialSpec` is not set, an account that does
  not match is left out of the republished item.
- Markdown (`source:markdown`, `_source.markdown`) takes precedence over HTML. Raw HTML inside Markdown is
  escaped.
- A submitted pubDate is kept if it is within 30 minutes of the submission. Otherwise the submission
  time is used.
- If the item is not in the source feed, rssmention follows its pagination and archives (`next_url`,
  JSON Feed Archives' `_archive.archive_url`, `<atom:link rel="next">`, RFC 5005's `<atom:link rel="prev-archive">`)
  on the same host, for up to 10 pages.
- `_commenting.notifyReplies: false` (RSS: `<rm:commenting><rm:notifyReplies>false</rm:notifyReplies></rm:commenting>`)
  says that the author doesn't want reply mentions for the item. It is republished, and rssmention sends
  no reply mentions for replies to the item.
- `allowEdit` and `allowDelete` are `true` (always), `false` (never, the default), or a number of minutes after the
  publication (`date_published`) of the item, e.g. `allowEdit: 15`. Later changes are refused, and the item stays as
  it is. The limits don't apply to a submission that still waits for a moderator, nor to moderators.
- Re-sending the same source updates the item if `allowEdit` allows it. If `allowDelete` allows it and the
  feed answers 410, or the item is no longer in the feed or its pages, the item is deleted. A 404, or
  any other error, deletes nothing (Feed Submissions: a broken site must not delete comments, and authors may remove
  old feeds). If rssmention gives up before the last page, the item is not deleted. Mentions can always be
  updated and deleted, and a 404 withdraws them too (Mentions).
- A deleted comment with replies is replaced with a stub: "This comment was deleted." by "[deleted]", with the same
  guid and date, and `allowComments: false`. The replies stay, and their authors can still edit and delete them. The stub
  counts as a comment, takes no replies or reactions, and can't be turned into a comment again. It disappears with its
  last reply. It doesn't matter whether the author, a moderator or the admin deletes the comment. Deleting a post
  deletes all its comments.
- A re-sent source that changes nothing but `notifyReplies` is always accepted, even without `allowEdit`,
  and is not moderated again. If `allowEdit` doesn't allow it, any other change fails with `edit-not-allowed` on the
  status page.

Synchronous checks (URL syntax, target exists, comments allowed, limits, depth) answer with 400. If the
checks pass, the response is `201` with `Location: <status page>`. Processing then runs asynchronously,
one submission at a time (queue limit 100, after that 503).

### Encrypted submissions

Authors can send posts, comments and reactions that only rssmention can read
([Encrypted Submissions](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Encrypted-Submissions.md)): the source is a feed with
one item, encrypted with AES-256-GCM, and the webmention has the key in a third parameter, `source_key`. Feeds
announce it with `encryption` in their `submissions`, if the endpoint is `https`. A feed hosted elsewhere needs the new
`submissions` element (`/comments/<feed>/submissions.(json|xml)`) for that; [proxies](#proxies) have it at once.

- **This protects the way to rssmention only.** After decrypting, a submission is checked, moderated and published like
  any other, and the feeds here are public. Before that, only the moderators see it.
- **The key** is kept in memory until the submission is processed; it is never stored, logged or shown.
- **The status page is public**, so its texts quote nothing from an encrypted submission. The moderation queue doesn't
  link to the source, and its address isn't published.
- **AI moderation** sends the texts to another company. Encrypted ones wait for a moderator instead, unless the
  space's `moderation` has `encrypted: true`. What the model couldn't rate then is rated again from the queue, since the
  source can't be read again without the key.
- **A webmention without the key, or with a wrong one, changes nothing**: it fails with `source-key-missing` or
  `decryption-failed`, and what is published or waits stays. `encryption-unsupported` means that the file uses
  something that Encrypted Submissions doesn't define.
- **Edits** need a new key each time. To delete, the author sends an encrypted feed without items, or lets the source
  answer `410`.
- Mentions can't be encrypted.

### Example: sending a post

Alice publishes her feed at `https://alice.example.com/feed.xml` and wants to post in the group
`twowaves` on `https://rm.example.org`.

**1. Find the endpoint and the rules.** Fetch the group feed. The webmention endpoint is in `<rm:url>`
(JSON: `_submissions.url`), and in `<atom:link rel="webmention">`. `<rm:policies type="posts">`
lists the rules, for example whether a title is required and which HTML is allowed.

```
curl https://rm.example.org/groups/twowaves/posts.xml
```

**2. Publish the item in her own feed.** `source:inReplyTo` is the group feed. The `socialspec` account
must be the host name of her feed if `requireSocialSpec` is set.

```xml
<rss version="2.0" xmlns:source="http://source.scripting.com/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Alice's blog</title>
    <link>https://alice.example.com/</link>
    <source:account service="socialspec">@alice.example.com</source:account>
    <item>
      <guid isPermaLink="false">post-2026-11-04</guid>
      <title>Is RSS the better social network?</title>
      <link>https://alice.example.com/2026/11/rss-social</link>
      <pubDate>Wed, 04 Nov 2026 10:00:00 GMT</pubDate>
      <dc:creator>Alice</dc:creator>
      <description>&lt;p&gt;I think &lt;strong&gt;feeds&lt;/strong&gt; are all we need.&lt;/p&gt;</description>
      <source:markdown>I think **feeds** are all we need.</source:markdown>
      <source:inReplyTo>https://rm.example.org/groups/twowaves/posts.xml</source:inReplyTo>
    </item>
  </channel>
</rss>
```

The same item in JSON Feed:

```json
{
  "version": "https://jsonfeed.org/version/1.1",
  "title": "Alice's blog",
  "_source": { "accounts": { "socialspec": "@alice.example.com" } },
  "items": [{
    "id": "post-2026-11-04",
    "title": "Is RSS the better social network?",
    "url": "https://alice.example.com/2026/11/rss-social",
    "date_published": "2026-11-04T10:00:00Z",
    "authors": [{ "name": "Alice" }],
    "content_html": "<p>I think <strong>feeds</strong> are all we need.</p>",
    "_source": {
      "markdown": "I think **feeds** are all we need.",
      "inReplyTo": "https://rm.example.org/groups/twowaves/posts.json"
    }
  }]
}
```

**3. Send the webmention.** The source is the feed URL plus `#guid`. The target is the group feed.

```
curl -i https://rm.example.org/groups/twowaves/comment \
  --data-urlencode 'source=https://alice.example.com/feed.xml#post-2026-11-04' \
  --data-urlencode 'target=https://rm.example.org/groups/twowaves/posts.xml'
```

```
HTTP/1.1 201 Created
Location: https://rm.example.org/groups/twowaves/status/a8Kd03XpQz

{"status":"waiting","guid":"a8Kd03XpQz","statusUrl":"https://rm.example.org/groups/twowaves/status/a8Kd03XpQz"}
```

A request that fails the synchronous checks gets `400` with `{"type": "...", "message": "..."}`.

**4. Poll the status page** until the status is no longer `waiting`:

```
curl https://rm.example.org/groups/twowaves/status/a8Kd03XpQz
{"status":"success","pubDate":"2026-11-04T10:00:00.000Z","pubUrl":"https://rm.example.org/groups/twowaves/archive/posts.000002.json#a8Kd03XpQz"}
```

`pubUrl` is the post's address: the archive that holds it plus `#guid`. It never changes.

If the submission is rejected, the status contains a code and a reason, for example
`{"status":"failure","code":"title-required","text":"Posts require a title"}`. Other codes include
`too-short`, `too-long`, `fetch-failed`, `invalid-feed`, `item-not-found`, `ambiguous-source`, `in-reply-to-missing`,
`in-reply-to-mismatch`, `socialspec-missing`, `socialspec-mismatch`, `moderation-rejected` (a moderator
rejected it; `text` is the reason) and `moderation-queue-full`. While a moderator decides, the status is
`{"status":"pending"}`.
Mentions can fail with `link-missing`, `invalid-url`, `url-too-long`, `link-mismatch` (the link is not on the
source feed's host), `mention-missing` (neither `inReplyTo` nor the post's URL) and `mention-limit`.

**5. Comment on the post.** The post is now in the group feed with guid `a8Kd03XpQz`. To comment, Bob
publishes an item with `source:inReplyTo` set to the post's address,
`https://rm.example.org/groups/twowaves/archive/posts.000002.xml#a8Kd03XpQz`, and sends a webmention with
that target. `https://rm.example.org/groups/twowaves/posts.xml#a8Kd03XpQz` works as well.
His comment gets a guid like `a8Kd03XpQz-k2m9x` and appears in
`/groups/twowaves/comments/a8Kd03XpQz/comments.xml`. To reply to Bob, the target is that comments feed plus
`#a8Kd03XpQz-k2m9x`.

**6. Edit or delete (optional).** If the group sets `allowEdit`, Alice changes the item in her feed and
sends the same webmention again. If it sets `allowDelete`, she removes the item from her feed and sends
it again. To stop reply mentions for her post, she adds `notifyReplies: false` to it and sends it again;
that works in every group.

### Content rules

The HTML must be well-formed. `<p>` and `<br>` are always allowed. The other elements depend on the
rules:

| Rule | Elements |
|---|---|
| `allowStyle` | `strong`, `em`, `s` |
| `allowLinks` | `a` (requires `href`) |
| `allowCode` | `code`, `pre` |
| `allowQuote` | `q`, `blockquote` |
| `allowImages` | `img` (requires `src`) |
| `allowTables` | `table`, `thead`, `tbody`, `tr`, `td`, `th` (nesting is checked) |
| `allowLists` | `ul`, `ol`, `li` (nesting is checked) |
| `allowHeadlines` | `h1`–`h6` |
| `allowCards` | [Sharing and Linking](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Sharing-and-Linking.md#comments-and-group-posts) sharing cards, see below (off by default) |

Any other element causes a rejection. All attributes except `a@href`, `img@src` and `img@alt` are
removed. URLs must be absolute http(s) and at most 512 characters, and link text at most 120 characters.
Runs of more than two `<br>` are cut to two. A submission is allowed 3 `<br>` plus 1 per 80 characters
of text, and 3 `<p>` plus 1 per 200. With `urlAutoLinking`, bare URLs become links after validation,
so this also works when `allowLinks` is off.

**Sharing cards** (`allowCards`): posts and comments may share, quote and link other posts with
[Sharing and Linking](https://github.com/bigwide-net/RFCs/blob/main/Interactions/Sharing-and-Linking.md) cards: a
`blockquote class="sharing-card h-cite"` (plus `u-repost-of` for a share or `u-quotation-of` for a quote) at
the top level of the content, in the patterns of Sharing and Linking. Inside a card, its own elements are allowed, whatever
the other rules say: `p` (class `p-summary`), `div` (class `e-content`, the quoted text of a quote card), `a`
(`href`, `data-feed-href`, `data-socialspec`; classes `u-url`, `p-name`, `p-publication`, `p-author`, `h-card`),
`span` (`p-publication`, `p-author`, `data-socialspec`), `time` (`dt-published`, `datetime`), `img` (`u-photo`,
`src`, `alt`, `width`, `height`) and `strong`, and the blockquote's `cite`. The quoted text may contain `p`,
`br` and the elements of the rules that are on. Cards are checked strictly: a card needs a `u-url` link, a quote
card its quoted text; a class that isn't listed, a `data-feed-href` that isn't https, a `datetime` that isn't a
date, a `data-socialspec` that isn't an account, a card inside an element or inside another card, and any
other element reject the submission. Other attributes are removed. Link texts in cards may have 300
characters; bare URLs in cards are not auto-linked; a card's paragraphs don't count for the `<br>` and `<p>`
limits. Without `allowCards`, a submission with a card is rejected. Comment Markdown has no cards: clients send
cards as HTML, without `markdown`. Feeds announce the rule in their policies like the others (`allowCards`).

Length: `maxLength` counts the characters of the submitted Markdown, or of the HTML if there is no
Markdown, without fallback HTML (`without-extension-actions`), and counts cards with their visible text only. `minLength` (default 10) counts the visible text after rendering, with whitespace collapsed,
so markup doesn't count. It counts grapheme clusters, so an emoji such as ❤️ is one character. A post that is only an image fails `minLength` unless it is set to 0.

Characters: every string from the network is sanitized before use. Text (titles, author names,
content) keeps printable Unicode, normalized to NFC, but loses control characters (except tab and
newline), bidi overrides and isolates, zero-width and other invisible format characters, unpaired
surrogates and noncharacters, also when written as character references like `&#x202E;`. Author names
are cut to 100 characters. `source` and `target` must not contain such characters (or line breaks)
and are stored as normalized, pure-ASCII URLs. Guids of posts of a `feedComments` feed must be
printable ASCII of at most 512 characters. An item `link`/`url` that is not an absolute http(s) URL of
at most 512 characters is dropped. Of submissions that fail validation, at most 10,000 characters of
content are kept.

## Feed extensions

Every feed except the archives, which JSON Feed Archives leaves to the feed file, describes the group's submission
rules. A client can post and comment using only what the feed contains. rssmention uses three
vocabularies:

- **Source**: the [RSS `source:` namespace](http://source.scripting.com/) and its JSON Feed equivalent
  `_source`, defined in [JSON Feed Source](https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Source.md).
  It covers `markdown`, `accounts`, `inReplyTo` and `comments`. JSON Feed Source maps each `source:` element to a
  `_source` field, so both formats have the same content.
- **rssmention** (`https://rssmention.bigwide.net/`): `submissions` (the endpoint and rules) and
  `commenting` (whether a post accepts comments, and whether an author wants reply mentions). In RSS these
  use the `rm:` prefix. In JSON Feed they are `_submissions` and `_commenting`, each with `about` set to
  the namespace URL.
- **Archives**: [JSON Feed Archives](https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Archives.md)'s
  `_archive` in JSON Feed, [RFC 5005](https://www.rfc-editor.org/rfc/rfc5005) in RSS. See [Archives](#archives).

### JSON Feed

The group feed `/groups/twowaves/posts.json`, with the rules from `rssmention.example.json5`:

```json
{
  "version": "https://jsonfeed.org/version/1.1",
  "title": "Two Waves RSS Discussion",
  "description": "Discussions about RSS, podcasts, open social networks and similar technology",
  "home_page_url": "https://rm.example.org/groups/twowaves/posts.json",
  "feed_url": "https://rm.example.org/groups/twowaves/posts.json",
  "next_url": "https://rm.example.org/groups/twowaves/archive/posts.000002.json",
  "_submissions": {
    "about": "https://rssmention.bigwide.net/",
    "url": "https://rm.example.org/groups/twowaves/comment",
    "encryption": ["A256GCM"],
    "tos": "https://twowavesandadot.blog/discussion/tos.html",
    "policies": {
      "posts": {
        "minLength": 10, "maxLength": 8000, "urlAutoLinking": true, "allowStyle": true, "allowLinks": true,
        "allowCode": true, "allowQuote": false, "allowImages": false, "allowTables": false,
        "allowLists": true, "allowHeadlines": true, "requireSocialSpec": true, "title": "required",
        "allowEdit": false, "allowDelete": false
      },
      "comments": {
        "minLength": 10, "maxLength": 4000, "urlAutoLinking": true, "allowStyle": true, "allowLinks": true,
        "allowCode": true, "allowQuote": false, "allowImages": false, "allowTables": false,
        "allowLists": false, "allowHeadlines": false, "requireSocialSpec": true, "title": "none",
        "allowEdit": false, "allowDelete": false, "commentLimit": 1000, "maxDepth": 5
      }
    },
    "republish": "full"
  },
  "_source": {
    "about": "https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Source.md",
    "accounts": { "socialspec": "@twowavesandadot.blog" }
  },
  "_archive": {
    "about": "https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Archives.md",
    "archive_url": "https://rm.example.org/groups/twowaves/archive/posts.000002.json",
    "archive_template": "https://rm.example.org/groups/twowaves/archive/posts.{number}.json",
    "archive_size": 50
  },
  "items": [{
    "id": "a8Kd03XpQz",
    "url": "https://alice.example.com/2026/11/rss-social",
    "title": "Is RSS the better social network?",
    "content_html": "<p>I think <strong>feeds</strong> are all we need.</p>",
    "date_published": "2026-11-04T10:00:00.000Z",
    "authors": [{ "name": "Alice" }],
    "_source": {
      "about": "https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Source.md",
      "markdown": "I think **feeds** are all we need.",
      "accounts": { "socialspec": "@alice.example.com" },
      "comments": {
        "feedUrl": "https://rm.example.org/groups/twowaves/comments/a8Kd03XpQz/comments.json",
        "count": 3,
        "total": 7
      }
    },
    "_archive": { "index": 117 },
    "_commenting": { "about": "https://rssmention.bigwide.net/", "allowComments": true }
  }]
}
```

A comment in `/groups/twowaves/comments/a8Kd03XpQz/comments.json` also has `_source.inReplyTo`, which
points to its parent, with the feed that contains it and a title: the feed's title for a comment on a
post, the parent's own title (if any) for a reply to a comment. It has no `title`, and `_commenting`
only if its author asked for `notifyReplies: false`:

```json
{
  "id": "a8Kd03XpQz-k2m9x",
  "content_html": "<p>Agreed, but discovery is hard.</p>",
  "date_published": "2026-11-04T10:20:00.000Z",
  "authors": [{ "name": "Bob" }],
  "_source": {
    "about": "https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Source.md",
    "accounts": { "socialspec": "@bob.example.net" },
    "inReplyTo": {
      "value": "https://rm.example.org/groups/twowaves/archive/posts.000002.json#a8Kd03XpQz",
      "feedUrl": "https://rm.example.org/groups/twowaves/archive/posts.000002.json",
      "feedTitle": "Two Waves RSS Discussion"
    },
    "comments": {
      "feedUrl": "https://rm.example.org/groups/twowaves/comments/a8Kd03XpQz/a8Kd03XpQz-k2m9x/comments.json",
      "count": 1
    }
  }
}
```

| Field | Where | Meaning |
|---|---|---|
| `_submissions.url` | feed | webmention endpoint for posts and comments (`…/comment`) |
| `_submissions.encryption` | feed | `["A256GCM"]`: submissions may be [encrypted](#encrypted-submissions). Missing if the endpoint isn't `https`. RSS: `<rm:encryption>A256GCM</rm:encryption>` |
| `_submissions.tos` | feed | terms of service, if configured: `tos` in the config is an http(s) URL, or a file relative to the config (`.md`, `.txt` or `.html`) that is served at `/groups/<id>/tos.<ext>` (or `/comments/<id>/tos.<ext>`) |
| `_submissions.policies.posts` / `.comments` | feed | the effective rules (see [Content rules](#content-rules) and `rssmention.example.json5`). `comments` also has `commentLimit`, the maximum number of comments per post, and `maxDepth` |
| `_submissions.policies.mentions` | feed | feeds only: present if mentions are accepted. `url` is the mention endpoint (`…/mention`), `republish` is always `"link"`. Not part of Feed Submissions yet |
| `_submissions.republish` | feed | always `"full"`: submissions are republished in full in this feed |
| `_source.accounts.socialspec` | feed, item | the group's account (feed) or the verified author account (item). JSON Feed Source map form |
| `_source.markdown` | item | the Markdown the author submitted, if any. `content_html` is always set |
| `_source.inReplyTo` | comment | the parent post or comment: `value` is its address (a group post's archive, else the feed that contains it, plus `#guid`), `feedUrl` that feed, `feedTitle` the feed's title (post) or the parent's title (comment, if it has one) |
| `_source.comments.feedUrl` | item | the feed with the direct replies. Use it plus `#guid` as the target of a reply |
| `_source.comments.count` | item | number of direct replies |
| `_source.comments.total` | post | number of comments on all levels (limit: `comments.commentLimit`) |
| `_commenting.allowComments` | post | `false` if an admin closed the post for comments |
| `_commenting.notifyReplies` | item | `false` if the author doesn't want reply mentions; missing otherwise |
| `_submissions.policies.reactions` | feed | the allowed [reactions](#reactions), e.g. `"👍❤️😂"` (Reactions) |
| `_reactions` | post, comment, comment feed of a `feedComments` post | the counts of the [reactions](#reactions), e.g. `{"👍": 3}`; RSS: `<rm:reaction emoji="👍" count="3"/>` |
| `_mention.republish` | mention | marks a mention, which is republished as a link only (`"link"`); RSS: `<rm:mention republish="link"/>`. Not part of Feed Submissions yet |
| `next_url` | feed, archive | the newest archive (feed file), the next older archive (archive) |
| `_archive` | feed, archive, post | JSON Feed Archives, see [Archives](#archives) |

When submitting, the client feed uses the same fields: `_source.inReplyTo`, `_source.markdown` and
`_source.accounts`. rssmention also accepts the JSON Feed Source list form of `accounts`
(`[{"service": "socialspec", "name": "@host"}]`) and `inReplyTo` as an object with `value`. A post
can set `_commenting.allowComments: false` to start with comments disabled, and any item
`_commenting.notifyReplies: false`.

### RSS

The same post in `/groups/twowaves/posts.xml`:

```xml
<rss version="2.0" xmlns:source="http://source.scripting.com/" xmlns:rm="https://rssmention.bigwide.net/"
     xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/"
     xmlns:fh="http://purl.org/syndication/history/1.0">
<channel>
<title>Two Waves RSS Discussion</title>
<link>https://rm.example.org/groups/twowaves/posts.xml</link>
<description>Discussions about RSS, podcasts, open social networks and similar technology</description>
<atom:link rel="self" href="https://rm.example.org/groups/twowaves/posts.xml" type="application/rss+xml"/>
<atom:link rel="webmention" href="https://rm.example.org/groups/twowaves/comment"/>
<atom:link rel="prev-archive" href="https://rm.example.org/groups/twowaves/archive/posts.000002.xml"/>
<source:account service="socialspec">@twowavesandadot.blog</source:account>
<rm:submissions>
  <rm:url>https://rm.example.org/groups/twowaves/comment</rm:url>
  <rm:encryption>A256GCM</rm:encryption>
  <rm:tos>https://twowavesandadot.blog/discussion/tos.html</rm:tos>
  <rm:policies type="posts" minLength="10" maxLength="8000" urlAutoLinking="true" allowStyle="true" allowLinks="true"
    allowCode="true" allowQuote="false" allowImages="false" allowTables="false" allowLists="true"
    allowHeadlines="true" requireSocialSpec="true" title="required" allowEdit="false" allowDelete="false"/>
  <rm:policies type="comments" minLength="10" maxLength="4000" urlAutoLinking="true" allowStyle="true" allowLinks="true"
    allowCode="true" allowQuote="false" allowImages="false" allowTables="false" allowLists="false"
    allowHeadlines="false" requireSocialSpec="true" title="none" allowEdit="false" allowDelete="false"
    commentLimit="1000" maxDepth="5"/>
  <rm:republish>full</rm:republish>
</rm:submissions>
<item>
  <title>Is RSS the better social network?</title>
  <link>https://alice.example.com/2026/11/rss-social</link>
  <guid isPermaLink="false">a8Kd03XpQz</guid>
  <pubDate>Wed, 04 Nov 2026 10:00:00 GMT</pubDate>
  <dc:creator>Alice</dc:creator>
  <description>&lt;p&gt;I think &lt;strong&gt;feeds&lt;/strong&gt; are all we need.&lt;/p&gt;</description>
  <source:markdown>I think **feeds** are all we need.</source:markdown>
  <source:account service="socialspec">@alice.example.com</source:account>
  <source:comments count="3" feedUrl="https://rm.example.org/groups/twowaves/comments/a8Kd03XpQz/comments.xml"/>
  <rm:commenting><rm:allowComments>true</rm:allowComments></rm:commenting>
</item>
</channel>
</rss>
```

Comments in RSS also have `<source:inReplyTo>`, with the feed and the title as attributes:
`<source:inReplyTo feedUrl="…/archive/posts.000002.xml" feedTitle="Two Waves RSS Discussion">…/archive/posts.000002.xml#a8Kd03XpQz</source:inReplyTo>`.
RSS has no field for the total comment count, nor for indexes.

### Archives

Every post of a group stays in an archive forever, as
[JSON Feed Archives](https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Archives.md) describes for JSON Feed
and [RFC 5005](https://www.rfc-editor.org/rfc/rfc5005) for RSS:

- The archives are `/groups/<group>/archive/posts.<number>.(json|xml)`, numbered from `000000` for the
  oldest. Each holds 50 posts, newest first. New posts go into the newest archive; the next archive starts
  when it is full. Posts never move to another archive, so a post's address, its archive plus `#guid`,
  never changes. rssmention uses it as `pubUrl`, in `inReplyTo` and as the `source` of mentions.
  Archives change only when a post in them is edited or deleted, and are never deleted.
- The posts feed holds copies of the newest 50 posts. In JSON, its `_archive` has `archive_url` (the
  newest archive, also in `next_url`), `archive_template` and `archive_size: 50`. In RSS,
  `<atom:link rel="prev-archive">` names the newest archive.
- An archive's `_archive` has `updates_url` (the posts feed), `number` and, in the newest archive,
  `next_index`. Its `next_url` names the next older archive. In RSS, an archive has `<fh:archive/>`,
  `<atom:link rel="current">` for the posts feed and `<atom:link rel="prev-archive">` for the next older
  archive. Archives carry no `submissions`.
- Every post has an index, `_archive.index`, from 0 for the group's first post. It never changes, and the
  index of a deleted post is not used again.

## Storage

```
$RSSMENTION_VAR/groups/<group>/  or  $RSSMENTION_VAR/comments/<feed>/
  group-failed.json, group-published.json                             groups: latest 50, newest first
  queue.json                                                          the moderation queue: waiting submissions, entries for review
  moderation-tokens.json                                              tokens used by the model, per day
  archive/group-<log>-<n>.json                                        groups: 50 items per file, n from 1;
                                                                      group-published-<n> is archive n - 1
  comments/<post>/post.json                                           archive no., reply counts, allowComments
  comments/<post>/comments-published-<parent>.json                    direct replies to <parent>
  comments/<post>/comments-failed-<parent>.json                       latest 50 failed replies
  comments/<post>/mentions-published.json, mentions-failed.json       feeds: mentions of <post>
  comments/<post>/reactions.json                                      reactions to <post> and its comments, by account;
                                                                      the counts are in post.json
  sources.json                                                        source URL → guid (edits/deletes)
$RSSMENTION_VAR/websub.json                                           WebSub subscriptions
$RSSMENTION_VAR/stats.json                                            the dashboard's counters, per minute, for 24 hours
$RSSMENTION_VAR/dashboard.json                                        the dashboard's members, passkeys, invitations, sessions (hashes)
```

Post guids are 10 base62 characters. For posts of `feedComments`, the post guid is derived from the
feed id and the post's own guid (SHA-256), and `post.json` stores the original guid in `external` and its
link in `externalUrl`. A comment or mention guid is `<parent-guid>-<5 base36 characters>`.

## License

MIT, see [LICENSE](LICENSE).
