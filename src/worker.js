// Origins site: the home of the Origins newsletter and podcast.
// Every page is built here from three sources:
//   1. The beehiiv newsletter feed (NEWSLETTER_FEED_URL): every issue, in full.
//      Each issue gets its own page at /newsletter/<slug>.
//   2. The beehiiv podcast feed (FEED_URL): title, description, date, audio, runtime.
//   3. Optional per-episode extras in public/data/episodes/<number>.json:
//      YouTube video, chapters, guest, show notes, transcript, roles.
// Settings (links, feed address, launch switch) live in wrangler.jsonc.

const FEED_CACHE_SECONDS = 600;

// ---------- small helpers ----------

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Only http(s) links are ever written into a page.
const safeUrl = (value) => (/^https?:\/\//i.test(String(value ?? '').trim()) ? String(value).trim() : '');

const decodeEntities = (s) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

const unwrap = (s) => {
  const cdata = s.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return cdata ? cdata[1] : decodeEntities(s);
};

const tagText = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? unwrap(m[1]).trim() : '';
};

const tagAttr = (xml, name, attr) => {
  const m = xml.match(new RegExp(`<${name}\\s[^>]*?${attr}\\s*=\\s*["']([^"']*)["']`, 'i'));
  return m ? decodeEntities(m[1]) : '';
};

// Feed descriptions arrive as HTML. Turn them into plain paragraphs.
const toParagraphs = (html) =>
  decodeEntities(
    html
      .replace(/<\s*(br|\/p|\/div|\/li|\/h\d)\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

const slugify = (s) =>
  s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70);

const formatDate = (date) =>
  date && !isNaN(date) ? date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';

const formatRuntime = (raw) => {
  if (!raw) return '';
  const parts = String(raw).split(':').map(Number);
  if (parts.some(isNaN)) return '';
  const seconds = parts.reduce((total, n) => total * 60 + n, 0);
  return seconds >= 60 ? `${Math.round(seconds / 60)} min` : '';
};

const toSeconds = (stamp) =>
  String(stamp ?? '').split(':').map(Number).reduce((total, n) => total * 60 + (isNaN(n) ? 0 : n), 0);

const pad2 = (n) => String(n).padStart(2, '0');

// ---------- feed ----------

export function parseFeed(xml) {
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  const episodes = items.map((item) => {
    const title = tagText(item, 'title');
    const body = tagText(item, 'content:encoded') || tagText(item, 'description') || tagText(item, 'itunes:summary');
    return {
      title,
      paragraphs: toParagraphs(body),
      date: new Date(tagText(item, 'pubDate')),
      audio: safeUrl(tagAttr(item, 'enclosure', 'url')),
      runtime: formatRuntime(tagText(item, 'itunes:duration')),
      number: parseInt(tagText(item, 'itunes:episode'), 10) || null,
      type: tagText(item, 'itunes:episodeType') || 'full',
      image: safeUrl(tagAttr(item, 'itunes:image', 'href'))
    };
  }).filter((ep) => ep.title && ep.type !== 'trailer');

  // Oldest first, so episodes without a number in the feed still count up from 1.
  episodes.sort((a, b) => a.date - b.date);
  episodes.forEach((ep, i) => {
    if (!ep.number) ep.number = i + 1;
    ep.slug = `${ep.number}-${slugify(ep.title)}`;
    ep.summary = ep.paragraphs[0] || '';
  });
  return episodes.reverse(); // newest first
}

// Fetches a feed, parses it, and keeps the result for FEED_CACHE_SECONDS.
async function cachedFeed(ctx, name, feedUrl, parse) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://feed-cache.internal/${name}`);
  const revive = (rows) => rows.map((row) => ({ ...row, date: new Date(row.date) }));
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return revive(await hit.json());
  }
  let rows = [];
  try {
    const res = await fetch(feedUrl, { headers: { 'user-agent': 'origins-site' } });
    if (res.ok) rows = parse(await res.text());
  } catch (err) {
    console.log(`Feed fetch failed (${name}):`, err.message);
  }
  if (cache && rows.length) {
    const stored = new Response(JSON.stringify(rows), {
      headers: { 'content-type': 'application/json', 'cache-control': `max-age=${FEED_CACHE_SECONDS}` }
    });
    ctx.waitUntil(cache.put(cacheKey, stored));
  }
  return rows;
}

const getEpisodes = (env, ctx) => cachedFeed(ctx, 'episodes', env.FEED_URL, parseFeed);

// ---------- LinkedIn subscriber count ----------
// The sponsor page's LinkedIn number comes from the "current" tab of a Google Sheet, published to
// the web as CSV (LINKEDIN_SUBSCRIBERS_CSV in wrangler.jsonc). Expected columns:
// linkedin_subscribers, updated_at. Anything else, or a sheet that cannot be reached, is ignored
// and the page falls back to the number written in KIT.
export function parseSubscriberCsv(csv) {
  const [head, row] = String(csv || '').trim().split(/\r?\n/).map((line) => line.split(',').map((cell) => cell.trim().replace(/^"|"$/g, '')));
  if (!head || !row) return [];
  const count = Number(row[head.indexOf('linkedin_subscribers')]);
  const date = new Date(row[head.indexOf('updated_at')]);
  return Number.isInteger(count) && count > 0 && count < 10000000 && !isNaN(date) ? [{ count, date }] : [];
}

async function getLinkedinSubscribers(env, ctx) {
  const url = safeUrl(env.LINKEDIN_SUBSCRIBERS_CSV);
  const [live] = url ? await cachedFeed(ctx, 'linkedin-subscribers', url, parseSubscriberCsv) : [];
  return live
    ? { value: live.count.toLocaleString('en-US'), asOf: formatDate(live.date), source: 'sheet' }
    : { value: KIT.linkedinSubscribers, asOf: KIT.linkedinSubscribersAsOf, source: 'fallback' };
}

// ---------- episode videos ----------
// Each episode's YouTube video is found automatically: the channel's public feed is read and a
// video is matched to an episode by title, so nobody pastes links. The audio-only copies in the
// show's podcast playlist are never matched (see withoutPodcastCopies). A youtubeId written in
// public/data/episodes/<number>.json always wins. The daily job (scripts/archive-videos.mjs)
// saves each match into that file, so it stays put after the video leaves YouTube's short feed.
export function parseVideos(xml) {
  return (xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) || [])
    .map((entry) => {
      const href = decodeEntities((entry.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/) || [])[1] || '');
      return { id: tagText(entry, 'yt:videoId'), title: tagText(entry, 'title'), date: new Date(tagText(entry, 'published')), short: /\/shorts\//.test(href) };
    })
    .filter((video) => /^[\w-]{6,20}$/.test(video.id) && video.title);
}

const plainTitle = (text) => String(text || '').toLowerCase().replace(/&/g, ' and ').replace(/#[\w-]+/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

// The guest's name from a title in the "[Hook] | Origin Stories: [Name]" format, or ''.
export function guestFromTitle(title) {
  const match = String(title || '').match(/origin stor(?:y|ies)\s*[:\-–—]\s*(.+)$/i);
  return match ? match[1].replace(/\s*[|(].*$/, '').trim() : '';
}

// The video for an episode: same title, or one title inside the other, or (failing that) the only
// full-length Origin Stories video that names the same guest. Shorts are never matched.
export function matchVideo(episode, videos) {
  const full = (videos || []).filter((video) => !video.short);
  const want = plainTitle(episode.title);
  if (!want) return '';
  const same = full.find((video) => plainTitle(video.title) === want);
  if (same) return same.id;
  const inside = full.filter((video) => {
    const have = plainTitle(video.title);
    return Math.min(have.length, want.length) >= 20 && (have.includes(want) || want.includes(have));
  });
  if (inside.length === 1) return inside[0].id;
  const guest = plainTitle(guestFromTitle(episode.title));
  if (guest.length >= 5) {
    const named = full.filter((video) => { const have = plainTitle(video.title); return have.includes(guest) && have.includes('origin stor'); });
    if (named.length === 1) return named[0].id;
  }
  return '';
}

// beehiiv also sends each podcast episode to YouTube as an audio-only copy with the same title as
// the real video. Those copies sit in the show's podcast playlist (YOUTUBE_PODCAST_PLAYLIST), so
// anything in that playlist is left out and an episode is only ever matched to the filmed video.
export function withoutPodcastCopies(videos, podcastCopies) {
  const copies = new Set((podcastCopies || []).map((video) => video.id));
  return (videos || []).filter((video) => !copies.has(video.id));
}

export const podcastPlaylistFeed = (env) => {
  const playlist = /^PL[\w-]{8,}$/.test(env.YOUTUBE_PODCAST_PLAYLIST || '') ? env.YOUTUBE_PODCAST_PLAYLIST : '';
  return playlist ? `https://www.youtube.com/feeds/videos.xml?playlist_id=${playlist}` : '';
};

async function getVideos(env, ctx) {
  const channel = (String(env.YOUTUBE_URL || '').match(/\/channel\/(UC[\w-]{10,})/) || [])[1];
  if (!channel) return [];
  const copiesFeed = podcastPlaylistFeed(env);
  const [videos, copies] = await Promise.all([
    cachedFeed(ctx, 'videos', `https://www.youtube.com/feeds/videos.xml?channel_id=${channel}`, parseVideos),
    copiesFeed ? cachedFeed(ctx, 'podcast-copies', copiesFeed, parseVideos) : []
  ]);
  // If the playlist could not be read, match nothing for now: showing no video beats showing the audio copy.
  if (copiesFeed && !copies.length) return [];
  return withoutPodcastCopies(videos, copies);
}

// ---------- newsletter issues ----------

// One entry per issue in the beehiiv newsletter feed, newest first.
// The slug is the last part of the issue's beehiiv address, so the two addresses match.
export function parseIssues(xml) {
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  return items
    .map((item) => {
      const title = tagText(item, 'title');
      const link = safeUrl(tagText(item, 'link'));
      const fromLink = link.match(/\/p\/([a-z0-9][a-z0-9-]*)\/?(?:[?#].*)?$/i);
      return {
        title,
        summary: toParagraphs(tagText(item, 'description')).join(' '),
        link,
        slug: fromLink ? fromLink[1].toLowerCase() : slugify(title),
        date: new Date(tagText(item, 'pubDate')),
        html: tagText(item, 'content:encoded')
      };
    })
    .filter((issue) => issue.title && issue.slug && issue.html)
    .sort((a, b) => b.date - a.date);
}

// Saved copies. A daily job (scripts/archive-issues.mjs, run by .github/workflows/archive-issues.yml)
// writes every issue in the feed to public/data/issues/<slug>.json and lists them all in
// public/data/issues/index.json. Nothing is ever removed, so an issue keeps its page here even
// after beehiiv drops it from the feed, and the pages still work if the feed is unreachable.
const ISSUE_SLUG = /^[a-z0-9][a-z0-9-]*$/;

async function getArchivedIssues(env, request) {
  try {
    const res = await env.ASSETS.fetch(new URL('/data/issues/index.json', request.url));
    if (!res.ok) return [];
    const rows = await res.json();
    if (!Array.isArray(rows)) return [];
    return rows
      .filter((row) => row && typeof row.title === 'string' && row.title && ISSUE_SLUG.test(row.slug || ''))
      .map((row) => ({ title: row.title, summary: String(row.summary || ''), link: safeUrl(row.link), slug: row.slug, date: new Date(row.date), html: '' }));
  } catch {
    return [];
  }
}

// Every issue, newest first: the feed's issues (in full) plus any saved issue the feed no longer has.
async function getIssues(env, ctx, request) {
  const [fromFeed, archived] = await Promise.all([
    safeUrl(env.NEWSLETTER_FEED_URL) ? cachedFeed(ctx, 'issues', env.NEWSLETTER_FEED_URL, parseIssues) : [],
    getArchivedIssues(env, request)
  ]);
  const inFeed = new Set(fromFeed.map((issue) => issue.slug));
  return [...fromFeed, ...archived.filter((issue) => !inFeed.has(issue.slug))].sort((a, b) => b.date - a.date);
}

// An issue's HTML: from the feed when it is there, otherwise from its saved copy.
async function getIssueHtml(env, request, issue) {
  if (issue.html) return issue.html;
  try {
    const res = await env.ASSETS.fetch(new URL(`/data/issues/${issue.slug}.json`, request.url));
    if (!res.ok) return '';
    const saved = await res.json();
    return saved && typeof saved.html === 'string' ? saved.html : '';
  } catch {
    return '';
  }
}

// An issue arrives as beehiiv's HTML. Before it goes on a page it is rebuilt from a short list
// of allowed tags and attributes: scripts, styles, forms, inline styling and beehiiv's footer are
// dropped, links back to the beehiiv copy of an issue are pointed at this site, and beehiiv's
// class names get a "bh-" prefix so they cannot collide with the site's own (styles.css).
const ISSUE_TAGS = new Set(['div', 'p', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'a', 'b', 'strong', 'i', 'em', 'u', 's', 'span', 'br', 'hr', 'img', 'blockquote', 'figure', 'figcaption', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'iframe', 'sup', 'sub', 'code', 'pre']);
const ISSUE_DROP = new Set(['style', 'script', 'noscript', 'template', 'form', 'input', 'button', 'select', 'option', 'textarea', 'object', 'embed', 'svg', 'math', 'video', 'audio', 'source', 'link', 'meta', 'base', 'title', 'head']);
const ISSUE_CLASS = /^(?:bh__|button|image|section|blockquote|content_break|embed|youtube_embed|heading|paragraph|link)[\w-]*$/;
const RESERVED_IDS = new Set(['main', 'subscribe', 'issues', 'listen']);

function issueLink(env, href) {
  const url = safeUrl(href);
  if (!url) return '';
  const home = safeUrl(env.NEWSLETTER_URL);
  if (home && url.startsWith(home)) {
    const post = url.slice(home.length).match(/^p\/([a-z0-9][a-z0-9-]*)\/?(?:[?#]|$)/i);
    if (post) return `/newsletter/${post[1].toLowerCase()}`;
    if (/^subscribe\b/i.test(url.slice(home.length))) return '/newsletter#subscribe';
  }
  return url;
}

export async function cleanIssueHtml(env, html) {
  const rewriter = new HTMLRewriter()
    .onDocument({ comments: (c) => c.remove(), doctype: (d) => d.remove && d.remove() })
    .on('*', {
      comments: (c) => c.remove(),
      element(el) {
        let tag = el.tagName.toLowerCase();
        const attr = (name) => el.getAttribute(name) || '';
        if (ISSUE_DROP.has(tag) || /beehiiv__footer/.test(attr('class'))) return el.remove();
        if (tag === 'h1') tag = el.tagName = 'h2'; // the page already has its own h1
        if (!ISSUE_TAGS.has(tag)) return el.removeAndKeepContent();

        const keep = {};
        const classes = attr('class').split(/\s+/).filter((c) => ISSUE_CLASS.test(c)).map((c) => `bh-${c}`);
        if (classes.length) keep.class = classes.join(' ');

        if (tag === 'a') {
          const href = attr('href').trim();
          if (/^#[\w-]+$/.test(href)) keep.href = href;
          else {
            const url = issueLink(env, href);
            if (url) {
              keep.href = url;
              if (!url.startsWith('/')) { keep.target = '_blank'; keep.rel = 'noopener'; }
            }
          }
        } else if (tag === 'img') {
          const src = attr('src').trim();
          if (!/^https:\/\//i.test(src)) return el.remove();
          keep.src = src;
          keep.alt = attr('alt');
          keep.loading = 'lazy';
        } else if (tag === 'iframe') {
          const video = attr('src').match(/^https:\/\/www\.youtube(?:-nocookie)?\.com\/embed\/([\w-]{6,20})/);
          if (!video) return el.remove();
          keep.src = `https://www.youtube-nocookie.com/embed/${video[1]}`;
          keep.title = 'Video';
          keep.loading = 'lazy';
          keep.allow = 'accelerometer; encrypted-media; picture-in-picture; fullscreen';
          keep.allowfullscreen = '';
        } else if (tag === 'blockquote' && /\btwitter-tweet\b/.test(attr('class'))) {
          // An embedded post from X. The feed only carries a link; X's own script (added to the
          // page by issuePage) swaps it for the full post. Without the script it stays a link.
          keep.class = 'twitter-tweet';
          keep['data-theme'] = 'dark';
          keep['data-dnt'] = 'true';
        } else if (tag === 'td' || tag === 'th') {
          for (const span of ['colspan', 'rowspan']) if (/^\d{1,2}$/.test(attr(span))) keep[span] = attr(span);
        } else if (/^h[2-4]$/.test(tag)) {
          const id = attr('id');
          if (/^[a-z0-9][\w-]*$/i.test(id) && !RESERVED_IDS.has(id)) keep.id = id;
        }

        for (const [name] of [...el.attributes]) el.removeAttribute(name);
        for (const [name, value] of Object.entries(keep)) el.setAttribute(name, value);
      }
    });
  return rewriter.transform(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })).text();
}

// Per-episode extras: public/data/episodes/<number>.json. Missing file = no extras.
async function getExtras(env, request, number) {
  try {
    const res = await env.ASSETS.fetch(new URL(`/data/episodes/${number}.json`, request.url));
    if (!res.ok) return {};
    const data = await res.json();
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

// ---------- shared layout ----------

const PLAY_ICON = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><path d="M3 1.5v13l11-6.5z" fill="currentColor"/></svg>';

function listenButtons(env, { primary = true } = {}) {
  const links = [
    [env.YOUTUBE_URL, `${PLAY_ICON}Watch on YouTube`, primary ? 'btn btn-pink' : 'btn'],
    [env.SPOTIFY_URL, 'Spotify', 'btn'],
    [env.APPLE_URL, 'Apple Podcasts', 'btn']
  ];
  return links
    .filter(([url]) => safeUrl(url))
    .map(([url, label, cls]) => `<a class="${cls}" href="${esc(safeUrl(url))}">${label}</a>`)
    .join('');
}

// Every page carries the retro accents at the end of public/styles.css (pixel labels, chunky buttons).
// canonical: the page's own path, for pages search engines should treat as the original.
function layout(env, { title, description, path, body, image, canonical = '', head = '' }) {
  const nav = [['/newsletter', 'Newsletter'], ['/episodes', 'Podcast'], ['/about', 'About'], ['/guest', 'Be a guest'], ['/sponsor', 'Sponsor']]
    .map(([href, label]) => `<a href="${href}"${path.startsWith(href) ? ' aria-current="page"' : ''}>${label}</a>`)
    .join('');
  const footLinks = (pairs) => pairs.filter(([url]) => url).map(([url, label]) => `<a href="${esc(url)}">${label}</a>`).join('');
  const fullTitle = title ? `${title} · Origins` : 'Origins: Where Leaders Got Their Start';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(description)}">
<meta name="theme-color" content="#151214">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="32x32 48x48">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${esc(image || '/assets/cover.jpg')}">
<meta name="twitter:card" content="summary_large_image">
${env.SITE_LIVE === 'true' ? '' : '<meta name="robots" content="noindex, nofollow">'}
${canonical && safeUrl(env.SITE_URL) ? `<link rel="canonical" href="${esc(safeUrl(env.SITE_URL).replace(/\/+$/, '') + canonical)}">` : ''}
${safeUrl(env.NEWSLETTER_FEED_URL) ? `<link rel="alternate" type="application/rss+xml" title="Origins newsletter" href="${esc(safeUrl(env.NEWSLETTER_FEED_URL))}">` : ''}
<link rel="alternate" type="application/rss+xml" title="Origins podcast" href="${esc(env.FEED_URL)}">${head}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Anton&family=Press+Start+2P&family=Space+Grotesk:wght@400;500;700&family=Yellowtail&display=swap">
<link rel="stylesheet" href="/styles.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="wrap site-head">
<a class="logo" href="/" aria-label="Origins home">Origins</a>
<nav aria-label="Main">${nav}<a class="btn btn-mint" href="/newsletter#subscribe">Subscribe</a></nav>
</header>
<main id="main">
${body}
</main>
<footer class="site-foot">
<div class="wrap">
<div class="stack" style="max-width:360px;gap:8px">
<a class="logo" href="/">Origins</a>
<div class="muted">Where Leaders Got Their Start. A Property and Technology production.</div>
</div>
<div class="cols">
<div class="col"><b>Origins</b><a href="/newsletter">Newsletter</a><a href="/episodes">Podcast</a><a href="/about">About</a><a href="/guest">Be a guest</a><a href="/sponsor">Sponsor</a></div>
<div class="col"><b>Listen</b>${footLinks([[safeUrl(env.YOUTUBE_URL), 'YouTube'], [safeUrl(env.SPOTIFY_URL), 'Spotify'], [safeUrl(env.APPLE_URL), 'Apple Podcasts'], [safeUrl(env.FEED_URL), 'RSS feed']])}</div>
<div class="col"><b>More</b>${footLinks([[safeUrl(env.JOBS_URL), 'Job board'], [safeUrl(env.HUB_URL), 'Property and Technology'], ['https://www.linkedin.com/in/evanprothrohoward', 'Evan on LinkedIn']])}</div>
</div>
</div>
</footer>
<script src="/site.js" defer></script>
</body>
</html>`;
}

const page = (html, status = 200) =>
  new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' } });

const episodeRow = (ep) => `<a class="ep-row" href="/episodes/${esc(ep.slug)}">
<span class="ep-num">EP. ${pad2(ep.number)}</span>
<span class="ep-main"><span class="ep-title">${esc(ep.title)}</span></span>
<span class="muted">${esc([formatDate(ep.date), ep.runtime].filter(Boolean).join(' · '))}</span>
</a>`;

// Hidden field real people never fill in; bots do. The id keeps it unique when a page has two forms.
const honeypot = (id) => `<div class="hp" aria-hidden="true"><label for="${id}">Leave this empty</label><input id="${id}" name="website2" type="text" tabindex="-1" autocomplete="off"></div>`;

// The email signup. Posts to /api/subscribe, which adds the address to beehiiv.
const subscribeForm = (id, { button = 'btn btn-pink', note = 'Free. One email a week. Unsubscribe anytime.' } = {}) => `<form class="subscribe stack" style="gap:10px" action="/api/subscribe" method="post" data-api>
<label for="${id}">Email address</label>
<div class="row"><input id="${id}" name="email" type="email" required placeholder="you@company.com" autocomplete="email"><button class="${button}" type="submit">Subscribe free</button></div>
${honeypot(`${id}-hp`)}
<p class="hint" role="status" aria-live="polite" style="margin:0">${note}</p>
</form>`;

const newsletterCta = (env) => `<section class="wrap" style="padding-top:56px;padding-bottom:32px">
<div class="cta">
<div class="stack" style="gap:10px">
<h2 class="display">Get Origins every Wednesday</h2>
<p>The best open roles in property and technology, who moved this week, and the founders making their first hires.</p>
<a href="${esc(safeUrl(env.JOBS_URL))}">Browse the job board</a>
</div>
${subscribeForm('cta-email', { button: 'btn btn-ink' })}
</div>
</section>`;

const issueRow = (issue) => `<a class="ep-row issue-row" href="/newsletter/${esc(issue.slug)}">
<span class="issue-date">${esc(formatDate(issue.date))}</span>
<span class="ep-main"><span class="ep-title">${esc(issue.title)}</span>${issue.summary ? `<span class="muted">${esc(issue.summary)}</span>` : ''}</span>
</a>`;

// ---------- pages ----------

const SHOW_PITCH = 'Founders and executives in property and technology on their first break, the moves that shaped their careers, and who they’re hiring now. Hosted by Evan Howard.';

const ORIGINS_PITCH = 'A weekly newsletter and a podcast for the people building property and technology: the best open roles, the biggest moves, and how the industry’s leaders got their start.';

function homePage(env, episodes, issues) {
  const latestIssue = issues[0];
  const issueBand = latestIssue
    ? `<section class="band"><div class="wrap">
<div class="stack" style="gap:14px">
<div class="kicker">Latest issue · ${esc(formatDate(latestIssue.date))}</div>
<h2 class="display" style="font-size:clamp(30px,3.8vw,44px)">${esc(latestIssue.title)}</h2>
${latestIssue.summary ? `<p style="margin:0">${esc(latestIssue.summary)}</p>` : ''}
<div class="row"><a class="btn btn-ink" href="/newsletter/${esc(latestIssue.slug)}">Read the issue</a><a href="/newsletter#issues">Every issue</a></div>
</div>
</div></section>`
    : '';

  const moreIssues = issues.slice(1, 5);
  const issueList = moreIssues.length
    ? `<section class="wrap section">
<div class="section-head"><h2 class="display">Recent issues</h2><a href="/newsletter#issues"><b>All issues</b></a></div>
${moreIssues.map(issueRow).join('')}
</section>`
    : '';

  const latest = episodes[0];
  const latestEpisode = latest
    ? `<div class="hero" style="padding-top:8px;padding-bottom:40px">
<div><a href="/episodes/${esc(latest.slug)}" aria-label="Watch ${esc(latest.title)}"><img class="frame cover" style="aspect-ratio:16/9" src="${esc(latest.image || '/assets/cover.jpg')}" alt=""></a></div>
<div class="stack" style="gap:14px">
<div class="kicker">Latest episode · EP. ${pad2(latest.number)}${latest.date && !isNaN(latest.date) ? ' · ' + esc(formatDate(latest.date)) : ''}${latest.runtime ? ' · ' + esc(latest.runtime) : ''}</div>
<h3 class="display" style="font-size:clamp(30px,3.6vw,42px)">${esc(latest.title)}</h3>
<p class="soft" style="margin:0">${esc(latest.summary)}</p>
<div class="row"><a class="btn btn-mint" href="/episodes/${esc(latest.slug)}">Watch the episode</a></div>
</div>
</div>`
    : '<p class="soft">Episode 01 is on the way. Subscribe to the newsletter and you will hear about it the day it drops.</p>';

  const list = episodes.length > 1 ? episodes.slice(0, 5).map(episodeRow).join('') : '';

  return layout(env, {
    title: '',
    description: ORIGINS_PITCH,
    path: '/',
    canonical: '/',
    body: `<section class="wrap hero">
<div class="stack" style="gap:24px">
<div class="kicker">Newsletter · Podcast · Property and technology</div>
<h1 class="display">Where leaders got their <span class="pink">start.</span></h1>
<p class="lede" style="max-width:540px">${ORIGINS_PITCH} By Evan Howard.</p>
<div id="subscribe" style="max-width:540px">${subscribeForm('hero-email')}</div>
</div>
<div><img class="frame cover" src="/assets/cover.jpg" alt="Origins cover art: a cowboy leaning on a half-chrome horse on a desert road under a pink sky, beside a neon Origins sign"></div>
</section>
${issueBand}
${issueList}
<section class="wrap section stack" style="gap:28px">
<div class="section-head" style="margin-bottom:0"><div class="stack" style="gap:8px"><div class="kicker">The podcast</div><h2 class="display">Origin stories, told by the people who lived them</h2></div>${episodes.length > 5 ? '<a href="/episodes"><b>All episodes</b></a>' : ''}</div>
<p class="lede">${SHOW_PITCH}</p>
<div class="row" id="listen">${listenButtons(env)}</div>
${latestEpisode}
${list ? `<div>${list}</div>` : ''}
</section>
${newsletterCta(env)}
<section class="wrap cards" style="padding-top:32px">
<div class="card" style="padding:36px;gap:14px"><h2 class="display" style="font-size:36px">Be a guest</h2><p>Built or led something in property and technology? Tell us how you got your start, or nominate someone whose story should be heard.</p><a class="btn btn-mint" href="/guest">Nominate a guest</a></div>
<div class="card" style="padding:36px;gap:14px"><h2 class="display" style="font-size:36px">Sponsor Origins</h2><p>Put your company in front of the founders, executives and operators who read and listen.</p><a class="btn" href="/sponsor">See the media kit</a></div>
</section>`
  });
}

// ---------- newsletter pages ----------

function newsletterPage(env, issues) {
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.CONTACT_EMAIL || '') ? env.CONTACT_EMAIL : '';
  const follow = [['https://www.linkedin.com/in/evanprothrohoward', 'LinkedIn'], [safeUrl(env.YOUTUBE_URL), 'YouTube'], ['https://x.com/evanprothro_', 'X']]
    .filter(([url]) => url)
    .map(([url, label]) => `<a class="btn" href="${esc(url)}">${label}</a>`)
    .join('');
  return layout(env, {
    title: 'Newsletter',
    description: 'Origins is the weekly newsletter for property and technology: the best open roles, who moved, and the founders making their first hires. Every Wednesday.',
    path: '/newsletter',
    canonical: '/newsletter',
    body: `<section class="wrap hero" style="align-items:flex-start;padding-bottom:56px">
<div class="stack" style="gap:22px;flex:999 1 480px">
<div class="kicker">The newsletter · Every Wednesday</div>
<h1 class="display">Who’s hiring. Who moved. Who’s <span class="pink">next.</span></h1>
<p class="lede">Once a week, I send the best open roles in property and technology, the executive moves worth knowing about, and the founders making their first hires.</p>
<div class="row"><a class="btn btn-pink" href="#subscribe">Subscribe free</a><a href="#issues" style="font-weight:700;padding:14px 8px">Read past issues</a></div>
</div>
<div class="formbox" id="subscribe" style="flex:1 1 360px">
<h2 class="display" style="font-size:32px">Subscribe free</h2>
${subscribeForm('nl-email')}
</div>
</section>

<section class="wrap section stack" style="gap:28px">
<h2 class="display">In every issue</h2>
<div class="cards cards-two">
<div class="card"><div class="num">01</div><h3>The roles</h3><p>Leadership and go-to-market openings at operators and proptech companies, picked by hand each week.</p></div>
<div class="card"><div class="num">02</div><h3>Who moved</h3><p>New CEOs, board seats and executive hires, with a line on why each one matters.</p></div>
<div class="card"><div class="num">03</div><h3>Stage zero</h3><p>Founders making their first hires, and the founding seats they are trying to fill.</p></div>
<div class="card"><div class="num">04</div><h3>On the road</h3><p>The events worth your time over the next few weeks, plus a few good reads.</p></div>
</div>
</section>

<section class="wrap section" id="issues">
<div class="section-head"><h2 class="display">Every issue</h2></div>
${issues.length ? issues.map(issueRow).join('') : `<p class="soft">Issues are loading. In the meantime you can <a href="${esc(safeUrl(env.NEWSLETTER_URL))}">read them here</a>.</p>`}
</section>

<section class="wrap cards cards-two" style="padding-top:56px">
<div class="card" style="padding:36px;gap:14px"><h2 class="display" style="font-size:36px">Hiring, or made a move?</h2><p>Send the role or the announcement and it will be considered for the next issue.</p>${email ? `<a class="btn btn-mint" href="mailto:${esc(email)}?subject=${encodeURIComponent('For Origins')}">Send your news</a>` : ''}</div>
<div class="card" style="padding:36px;gap:14px"><h2 class="display" style="font-size:36px">Sponsor Origins</h2><p>Put your company in front of the founders, executives and operators who read every week.</p><a class="btn" href="/sponsor">See the media kit</a></div>
</section>

${newsletterCta(env)}

<section class="wrap section stack" style="gap:20px">
<div class="kicker">Beyond the inbox</div>
<h2 class="display">Follow along elsewhere</h2>
<div class="row">${follow}<a href="/episodes" style="font-weight:700;padding:14px 8px">Watch the podcast</a></div>
</section>`
  });
}

async function issuePage(env, request, issues, issue) {
  const index = issues.indexOf(issue);
  const newer = issues[index - 1];
  const older = issues[index + 1];
  const site = (safeUrl(env.SITE_URL) || '').replace(/\/+$/, '');
  const html = await getIssueHtml(env, request, issue);
  if (!html) return '';
  const firstImage = (html.match(/<img[^>]*\ssrc="(https:\/\/[^"]+)"/i) || [])[1];
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'NewsArticle',
    headline: issue.title.slice(0, 110),
    description: issue.summary,
    datePublished: !isNaN(issue.date) ? issue.date.toISOString() : undefined,
    author: { '@type': 'Person', name: 'Evan Howard', url: 'https://www.linkedin.com/in/evanprothrohoward' },
    publisher: { '@type': 'Organization', name: 'Origins' },
    mainEntityOfPage: site ? `${site}/newsletter/${issue.slug}` : undefined
  };
  const content = await cleanIssueHtml(env, html);
  const hasPost = content.includes('class="twitter-tweet"');
  return layout(env, {
    title: issue.title,
    description: (issue.summary || issue.title).slice(0, 200),
    path: '/newsletter',
    canonical: `/newsletter/${issue.slug}`,
    image: firstImage ? decodeEntities(firstImage) : '',
    head: `\n<meta property="og:type" content="article">\n<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>${hasPost ? '\n<script async src="https://platform.twitter.com/widgets.js" charset="utf-8"></script>' : ''}`,
    body: `<article>
<header class="wrap issue-wrap stack" style="padding-top:16px;padding-bottom:32px">
<nav aria-label="Breadcrumb" class="muted"><a href="/newsletter">Newsletter</a> / ${esc(formatDate(issue.date))}</nav>
<div class="kicker">Origins newsletter · ${esc(formatDate(issue.date))}</div>
<h1 class="display" style="font-size:clamp(34px,4.6vw,60px)">${esc(issue.title)}</h1>
${issue.summary ? `<p class="lede">${esc(issue.summary)}</p>` : ''}
<div class="muted">By Evan Howard</div>
</header>
<div class="wrap issue-wrap"><div class="issue">${content}</div></div>
</article>
${newsletterCta(env)}
<section class="pager" style="margin-top:32px"><div class="wrap">
${older ? `<a href="/newsletter/${esc(older.slug)}">Older · ${esc(formatDate(older.date))}</a>` : '<a href="/newsletter#issues">All issues</a>'}
${newer ? `<a href="/newsletter/${esc(newer.slug)}">Newer · ${esc(formatDate(newer.date))}</a>` : '<a href="/newsletter#issues">All issues</a>'}
</div></section>`
  });
}

function episodesPage(env, episodes) {
  return layout(env, {
    title: 'Episodes',
    description: 'Every episode of Origins: Where Leaders Got Their Start.',
    path: '/episodes',
    body: `<section class="wrap page-head stack">
<div class="kicker">Episodes</div>
<h1 class="display">Every origin <span class="pink">story.</span></h1>
</section>
<section class="wrap">${episodes.length ? episodes.map(episodeRow).join('') : '<p class="soft">No episodes yet. The first one is being recorded.</p>'}</section>
${newsletterCta(env)}`
  });
}

function episodePage(env, episodes, ep, extras) {
  const index = episodes.indexOf(ep);
  const newer = episodes[index - 1];
  const older = episodes[index + 1];
  const youtubeId = /^[\w-]{6,20}$/.test(extras.youtubeId || '') ? extras.youtubeId : '';
  const watchUrl = youtubeId ? `https://www.youtube.com/watch?v=${youtubeId}` : '';
  const poster = youtubeId ? `https://i.ytimg.com/vi/${youtubeId}/maxresdefault.jpg` : ep.image || '/assets/cover.jpg';
  const tags = Array.isArray(extras.tags) ? extras.tags : [];
  const chapters = Array.isArray(extras.chapters) ? extras.chapters : [];
  const notes = Array.isArray(extras.notes) ? extras.notes : [];
  const roles = Array.isArray(extras.roles) ? extras.roles : [];
  // Guest details come from the episode's data file; without one, the name is read from the title.
  const guest = extras.guest && extras.guest.name ? extras.guest : guestFromTitle(ep.title) ? { name: guestFromTitle(ep.title) } : null;

  const video = youtubeId
    ? `<div class="video frame"><a href="${watchUrl}" data-youtube="${youtubeId}" aria-label="Play episode ${ep.number}: ${esc(ep.title)}"><img src="${esc(poster)}" alt=""><svg aria-hidden="true" width="110" height="110" viewBox="0 0 110 110"><circle cx="55" cy="55" r="52" fill="#151214" stroke="#ff4f96" stroke-width="4"/><path d="M45 34v42l34-21z" fill="#ff4f96"/></svg></a></div>`
    : ep.audio
      ? `<div class="frame" style="padding:28px;background:#211c20"><audio controls preload="none" src="${esc(ep.audio)}" style="width:100%"></audio></div>`
      : '';

  const listen = [
    watchUrl && `<a class="btn btn-pink" href="${watchUrl}">${PLAY_ICON}Watch on YouTube</a>`,
    safeUrl(env.SPOTIFY_URL) && `<a class="btn" href="${esc(safeUrl(env.SPOTIFY_URL))}">Spotify</a>`,
    safeUrl(env.APPLE_URL) && `<a class="btn" href="${esc(safeUrl(env.APPLE_URL))}">Apple Podcasts</a>`,
    ep.audio && `<a href="${esc(ep.audio)}" style="font-weight:700;padding:14px 8px">Download the audio</a>`
  ].filter(Boolean).join('');

  const chapterList = chapters.length
    ? `<div><h2 class="display" style="font-size:36px;margin-bottom:12px">Chapters</h2>${chapters.map((c) => {
        const seconds = toSeconds(c.time);
        const href = watchUrl ? `${watchUrl}&t=${seconds}s` : '#';
        return `<a class="chapter" href="${href}"><b>${esc(c.time)}</b><span>${esc(c.title)}</span></a>`;
      }).join('')}</div>`
    : '';

  const showNotes = `<div class="stack" style="gap:14px"><h2 class="display" style="font-size:36px">Show notes</h2>
${(ep.paragraphs.length > 1 ? ep.paragraphs.slice(1) : ep.paragraphs).map((p) => `<p class="soft" style="margin:0">${esc(p)}</p>`).join('')}
${notes.length ? `<ul class="soft" style="margin:0;padding-left:22px">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}</div>`;

  const transcript = extras.transcript
    ? `<details><summary>Full transcript</summary><p class="muted" style="margin:0 0 12px">Auto-generated, so it may contain errors.</p><p class="transcript">${esc(extras.transcript)}</p></details>`
    : '';

  const person = (p, role) => `<div class="person">${safeUrl(p.photo) || /^\/[\w./-]+$/.test(p.photo || '') ? `<img src="${esc(p.photo)}" alt="">` : ''}<div><b>${esc(p.name)}</b><span class="muted">${esc(role)}</span>${safeUrl(p.linkedin) ? `<a href="${esc(safeUrl(p.linkedin))}" style="padding:6px 0">LinkedIn</a>` : ''}</div></div>`;

  const people = `<div class="card" style="gap:18px;align-items:stretch"><h2 class="kicker" style="margin:0">In this episode</h2>
${guest ? person(guest, [guest.title, guest.company].filter(Boolean).join(', ')) : ''}
${person({ name: 'Evan Howard', photo: '/assets/evan.jpg', linkedin: 'https://www.linkedin.com/in/evanprothrohoward' }, 'Host, Property and Technology')}</div>`;

  const rolesBox = roles.length
    ? `<div class="box box-mint" id="roles" style="gap:6px"><h2 class="display" style="font-size:28px;margin-bottom:8px">Roles from this week’s roundup</h2>
${roles.map((r) => `<a class="role" href="${esc(safeUrl(r.url) || safeUrl(env.JOBS_URL))}"><b>${esc(r.title)}</b><span>${esc([r.company, r.location].filter(Boolean).join(' · '))}</span></a>`).join('')}
<a href="${esc(safeUrl(env.JOBS_URL))}" style="font-weight:700;padding:12px 0 0;border-top:2px solid #151214;align-self:stretch">See every open role on the job board</a></div>`
    : `<div class="box box-mint"><h2>Hiring in property and technology?</h2><p>Every episode closes with a roundup of open roles from the Origins newsletter.</p><a href="${esc(safeUrl(env.JOBS_URL))}"><b>See the job board</b></a></div>`;

  return layout(env, {
    title: `EP. ${pad2(ep.number)}: ${ep.title}`,
    description: ep.summary.slice(0, 200),
    path: '/episodes',
    image: poster,
    body: `<section class="wrap stack" style="padding-top:16px;padding-bottom:40px">
<nav aria-label="Breadcrumb" class="muted"><a href="/episodes">Episodes</a> / EP. ${pad2(ep.number)}</nav>
<div class="kicker">${esc([`Episode ${pad2(ep.number)}`, formatDate(ep.date), ep.runtime].filter(Boolean).join(' · '))}</div>
<h1 class="display" style="max-width:980px;font-size:clamp(40px,5.6vw,76px)">${esc(ep.title)}</h1>
${ep.summary ? `<p class="lede" style="max-width:760px">${esc(ep.summary)}</p>` : ''}
${tags.length ? `<div class="tags">${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
</section>
<section class="wrap" style="padding-bottom:32px">
${video}
<div class="row" style="margin-top:32px">${listen}</div>
</section>
<section class="wrap split" style="padding-top:40px;padding-bottom:72px">
<div class="main stack" style="gap:56px">${chapterList}${showNotes}${transcript}</div>
<aside>${people}${rolesBox}
<div class="box"><h2>Know someone with a story?</h2><p class="soft">Every guest names who we should talk to next. You can too.</p><a href="/guest"><b>Nominate a guest</b></a></div>
</aside>
</section>
<section class="pager"><div class="wrap">
${older ? `<a href="/episodes/${esc(older.slug)}">Older · EP. ${pad2(older.number)}</a>` : '<a href="/episodes">All episodes</a>'}
${newer ? `<a href="/episodes/${esc(newer.slug)}">Newer · EP. ${pad2(newer.number)}</a>` : '<a href="/episodes">All episodes</a>'}
</div></section>`
  });
}

function aboutPage(env) {
  return layout(env, {
    title: 'About',
    description: SHOW_PITCH,
    path: '/about',
    body: `<section class="wrap page-head stack">
<div class="kicker">About the show</div>
<h1 class="display" style="max-width:900px">Origins: where leaders got their <span class="pink">start.</span></h1>
<p class="lede">Founders and executives in property and technology share how they got their start: the first break, the moves that shaped their careers, and who they’re hiring now.</p>
</section>
<section class="wrap" style="padding-bottom:72px"><img class="frame cover" src="/assets/cover.jpg" alt="Origins cover art: a cowboy leaning on a half-chrome horse on a desert road under a pink sky"></section>
<section class="wrap stack" style="gap:28px;padding-bottom:72px">
<h2 class="display">How an episode runs</h2>
<div class="cards">
<div class="card"><div class="num">01</div><h3>The origin story</h3><p>A long-form interview built around the moments that changed the guest’s path.</p></div>
<div class="card"><div class="num">02</div><h3>Quick-fire and close</h3><p>A quick-fire round, a closing ritual, and the guest names who we should talk to next.</p></div>
<div class="card"><div class="num">03</div><h3>Jobs roundup</h3><p>A short roundup of the best open roles from the Origins newsletter, recorded fresh each release week.</p></div>
</div>
</section>
<section class="band"><div class="wrap">
<img class="host-photo" src="/assets/evan.jpg" alt="Evan Howard" width="220" height="220">
<div class="stack" style="gap:12px">
<div class="kicker">Your host</div>
<h2 class="display" style="font-size:48px">Evan Howard</h2>
<p style="margin:0;font-size:22px;font-weight:700">Connecting people, experiences, and revenue.</p>
<p style="margin:0;font-size:19px">Evan runs Property and Technology, home of the Origins newsletter and the Founders &amp; Friends job board.</p>
<a href="https://www.linkedin.com/in/evanprothrohoward">Evan on LinkedIn</a>
</div>
</div></section>
<section class="wrap section stack" style="gap:28px">
<h2 class="display">Watch, listen and read</h2>
<div class="row">${listenButtons(env)}<a href="/newsletter" style="font-weight:700;padding:14px 8px">Get the Origins newsletter</a></div>
</section>`
  });
}

const field = (id, label, { type = 'text', placeholder = '', hint = '', area = false, required = false, autocomplete = '' } = {}) =>
  `<div class="field"><label for="${id}">${label}</label>${hint ? `<span class="hint">${hint}</span>` : ''}${
    area
      ? `<textarea id="${id}" name="${id}" rows="5" maxlength="3000"${required ? ' required' : ''}></textarea>`
      : `<input id="${id}" name="${id}" type="${type}" maxlength="300" placeholder="${placeholder}"${required ? ' required' : ''}${autocomplete ? ` autocomplete="${autocomplete}"` : ''}>`
  }</div>`;

const HONEYPOT = honeypot('website2');

function guestPage(env) {
  return layout(env, {
    title: 'Be a guest',
    description: 'Nominate yourself or another leader in property and technology for the Origins podcast.',
    path: '/guest',
    body: `<section class="wrap page-head stack">
<div class="kicker">Be a guest</div>
<h1 class="display" style="max-width:900px">Tell us how you got your <span class="pink">start.</span></h1>
<p class="lede">Origins is a conversation about the handful of moments that changed your path. Put yourself forward, or nominate a leader in property and technology whose story should be heard.</p>
</section>
<section class="wrap split">
<form class="main formbox" action="/api/guest" method="post" data-api>
<h2 class="display" style="font-size:36px">Nominate a guest</h2>
<fieldset><legend>Who are you nominating?</legend>
<label class="radio"><input type="radio" name="nominating" value="Myself" checked>Myself</label>
<label class="radio"><input type="radio" name="nominating" value="Someone else">Someone else</label></fieldset>
<div class="two">${field('guest_name', 'Guest name', { required: true })}${field('company_title', 'Company and title', { required: true })}</div>
<div class="two">${field('linkedin', 'Guest LinkedIn', { type: 'url', placeholder: 'https://linkedin.com/in/' })}${field('email', 'Your email', { type: 'email', placeholder: 'you@company.com', required: true, autocomplete: 'email' })}</div>
${field('why', 'Why this story?', { area: true, required: true, hint: 'The first break, a turning point, a risk that paid off. A few sentences is plenty.' })}
${HONEYPOT}
<button class="btn btn-pink" type="submit">Send nomination</button>
<p class="hint" role="status" aria-live="polite" style="margin:0">We read every nomination. If it is a fit, you will hear from us to book a time.</p>
</form>
<aside>
<div class="box box-mint"><h2>What to expect</h2><ol><li>A short prep call or email so we know your story.</li><li>A recorded conversation with Evan, remote or in person.</li><li>You preview the clips before they go out.</li><li>A share kit on release day.</li></ol></div>
<div class="box"><h2>The conversation</h2><p class="soft">Your origin story, a quick-fire round, a closing ritual, and one question we ask everyone: who should we talk to next?</p></div>
</aside>
</section>`
  });
}

// ---------- sponsor media kit ----------
// This page uses the same styles as every other page (public/styles.css).
// Everything on /sponsor that changes over time lives in this one block.
// To update the page, edit the values here. Nothing below it needs touching.
//   - A stat with an empty value ('') stays hidden until you fill it in.
//   - A format with an empty price ('') shows "Rates on request", an email button to CONTACT_EMAIL.
//   - Empty lists (audience, partners, quotes) show their placeholder or stay hidden.
const KIT = {
  year: '2027',
  // Audience size. Shown as two cards in "The audience"; never added together, because some
  // readers are on both lists. Set showSubscriberCount to false to hide both cards.
  showSubscriberCount: true,
  subscriberCount: '568', // active email subscribers, from beehiiv
  subscriberCountAsOf: 'Dec 14, 2026',
  // LinkedIn newsletter subscribers. When LINKEDIN_SUBSCRIBERS_CSV is set in wrangler.jsonc the
  // site reads the live number from that sheet and these two lines are only the fallback.
  linkedinSubscribers: '897',
  linkedinSubscribersAsOf: 'Dec 14, 2026',

  stats: [
    // Each tile names its platform, what is measured, and the period.
    { value: '50%', platform: 'Newsletter', label: 'Open rate', note: 'Average, Nov 16 to Dec 14, 2026' },
    { value: '17%', platform: 'Newsletter', label: 'Of openers click a link', note: 'Average, Oct 22 to Nov 19, 2026' },
    // The issue count in this note is filled in from the real number of issues.
    { value: 'Weekly', platform: 'Newsletter', label: 'Sent every Wednesday', note: '{issues} issues since Sept 30, 2026' },
    // LinkedIn. Fill in a value and the tile appears.
    { value: '', platform: 'LinkedIn', label: 'Impressions', note: 'Last 28 days' },
    { value: '', platform: 'LinkedIn', label: 'Followers', note: 'Evan Howard + Founders & Friends' },
    { value: '', platform: 'LinkedIn', label: 'Newsletter subscribers', note: '' },
    // Later channels. Fill in when they are worth showing.
    { value: '', platform: 'Podcast', label: 'Listeners per episode', note: '' },
    { value: '', platform: 'YouTube', label: 'Views', note: 'Last 28 days' },
    { value: '', platform: 'X', label: 'Impressions', note: 'Last 28 days' }
  ],

  // Audience breakdown bars, e.g. { label: 'Founders and CEOs', percent: 38 }.
  // Hidden while empty. Fill from the LinkedIn demographics export.
  audienceSource: '', // e.g. 'LinkedIn follower demographics, Nov 2026'
  audienceByRole: [],
  audienceByIndustry: [],
  audienceBySeniority: [],

  // Recent work. Real issues and clips, each with a line on what it is.
  // Add clips the same way: { kind: 'Podcast clip', title, about, date, url }.
  samples: [
    {
      kind: 'Newsletter issue',
      title: 'AMH needs national leasing VP + Mesa Resi on the hunt for the GM who will build their talent engine.',
      about: 'A national leasing seat at one of the largest operators, a featured GM of Talent search, founding seats and the week’s moves.',
      date: 'Nov 18, 2026',
      url: 'https://origins.propertyandtechnology.com/newsletter/amhs-national-leasing-vp-and-ironledgers-founding-seats'
    },
    {
      kind: 'Newsletter issue',
      title: 'Haven wants a founding engineer. SmartRent and Property Meld want marketing leaders.',
      about: 'Founding and leadership roles at three proptech companies, plus board and executive appointments.',
      date: 'Nov 4, 2026',
      url: 'https://origins.propertyandtechnology.com/newsletter/haven-wants-a-founding-engineer-smartrent-and-property-meld-want-marketing-leaders'
    },
    {
      kind: 'Newsletter issue',
      title: 'Eli Wachs wants his first partnerships lead @ Footprint. Craig Robinson, new Roofstock CEO + Todd Jable is COO at Related Affordable',
      about: 'A founder hiring his first partnerships lead, two executive moves, and the week’s open roles.',
      date: 'Oct 21, 2026',
      url: 'https://origins.propertyandtechnology.com/newsletter/eli-wachs-wants-his-first-partnerships-lead-footprint-craig-robinson-is-new-roofstock-ceo-and-todd-j'
    }
  ],

  // What every sponsor gets after a newsletter placement runs.
  // sampleReport points at a file in public/; leave it '' to hide the download button.
  reporting: {
    turnaround: 'within 48 hours of the send',
    metrics: ['Emails delivered', 'Unique opens and open rate', 'Unique clicks on your link', 'Click rate as a share of opens'],
    analysis: ['What worked in your ad, tied to the numbers', 'What to try in your next placement'],
    method: 'Clicks are beehiiv’s verified unique email clicks, so bot clicks are excluded.',
    sampleReport: '/assets/media-kit/origins-sample-sponsor-report.pdf',
    sampleNote: 'Sample uses real numbers from the headline role in the Dec 9, 2026 issue, with the company’s name removed.'
  },

  formats: [
    {
      name: 'Newsletter primary',
      channel: 'Origins newsletter',
      when: 'Every Wednesday',
      specs: ['One per issue, placed near the top', 'Your logo or image, up to 100 words, one link', 'Written to read like the rest of the issue', 'Checked for spam-filter triggers and link count before it runs, and you approve the final copy'],
      price: ''
    },
    {
      name: 'Newsletter secondary',
      channel: 'Origins newsletter',
      when: 'Every Wednesday',
      specs: ['One per issue, placed mid-issue', 'Up to 40 words and one link'],
      price: ''
    },
    {
      name: 'Podcast host-read',
      channel: 'Origins podcast',
      when: 'With each episode',
      specs: ['Read by Evan, up to 60 seconds', 'Two slots per episode'],
      price: ''
    },
    {
      name: 'YouTube read',
      channel: 'Origins on YouTube',
      when: 'With each video episode',
      specs: ['The host read carried in the video episode', 'Your link in the description'],
      price: ''
    },
    {
      name: 'Featured job listing',
      channel: 'Newsletter + podcast',
      when: 'Weekly',
      specs: ['Your open role featured in the newsletter’s roles section', 'Named in the podcast jobs roundup'],
      price: ''
    },
    {
      name: 'Newsletter + podcast bundle',
      channel: 'Both, same week',
      when: 'With each episode',
      specs: ['Newsletter primary and a podcast host-read in the same week', 'One message, two formats'],
      price: ''
    }
  ],

  // Lines under the pricing table.
  pricingNotes: [
    'Multi-issue and multi-episode terms are discounted.',
    'Category exclusivity is available for the length of your term.',
    'Sponsored placements are always labeled as sponsored.',
    'Scope, dates, approvals and usage rights are confirmed in a short written agreement.'
  ],

  // Partner logos: { name: 'Company', logo: '/assets/partners/company.png', url: 'https://...' }
  partners: [],
  // The partners section ("Founding partners" with open logo slots until a partner is listed).
  // Hidden for now; set to true to show it again.
  showPartners: false,
  // Sponsor quotes: { quote: '...', name: 'Name', title: 'Title, Company' }
  quotes: [],
  // Ad examples: { format: 'Newsletter primary', image: '/assets/ads/example.png', caption: '...' }
  adExamples: []
};

function sponsorPage(env, { issueCount = 0, linkedin = { value: '', asOf: '' } } = {}) {
  const stats = KIT.stats
    .filter((s) => s.value)
    .map((s) => ({ ...s, note: s.note.includes('{issues}') ? (issueCount ? s.note.replace('{issues}', issueCount) : '') : s.note }));
  const audienceCards = KIT.showSubscriberCount
    ? `<div class="cards cards-two">
<div class="card"><div class="num">${esc(KIT.subscriberCount)}</div><h3>Email subscribers</h3><p>Active subscribers to the Origins newsletter, as of ${esc(KIT.subscriberCountAsOf)}.</p></div>
${linkedin.value ? `<div class="card"><div class="num">${esc(linkedin.value)}</div><h3>LinkedIn newsletter subscribers</h3><p>Subscribers to Origins on LinkedIn, as of ${esc(linkedin.asOf)}.</p></div>` : ''}
</div>
<p class="muted" style="margin:0">Some readers are on both lists, so the two numbers are not added together.</p>`
    : '';
  const statTiles = stats
    .map((s) => `<div class="stat"><div class="kicker">${esc(s.platform || '')}</div><div class="stat-value">${esc(s.value)}</div><div class="stat-label">${esc(s.label)}</div>${s.note ? `<div class="muted">${esc(s.note)}</div>` : ''}</div>`)
    .join('');

  const bars = (title, rows) =>
    rows.length
      ? `<div class="stack" style="gap:12px"><h3 style="margin:0;font-size:22px">${esc(title)}</h3>${rows
          .map((r) => {
            const pct = Math.max(0, Math.min(100, Number(r.percent) || 0));
            return `<div class="bar"><div class="bar-head"><span>${esc(r.label)}</span><b>${pct}%</b></div><div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div></div>`;
          })
          .join('')}</div>`
      : '';
  const breakdowns = [bars('Job titles', KIT.audienceByRole), bars('Industry mix', KIT.audienceByIndustry), bars('Seniority', KIT.audienceBySeniority)].filter(Boolean).join('');

  const samples = KIT.samples
    .filter((x) => safeUrl(x.url))
    .map((x) => `<a class="card sample" href="${esc(safeUrl(x.url))}"><div class="kicker">${esc(x.kind)}</div><h3>${esc(x.title)}</h3><p>${esc(x.about)}</p><div class="muted">${esc(x.date)}</div><b class="sample-link">Read it</b></a>`)
    .join('');

  // A format with no price shows "Rates on request" as an email link to CONTACT_EMAIL,
  // with the format's name in the subject line. Cards get a button, the table a plain link.
  const rateEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.CONTACT_EMAIL || '') ? env.CONTACT_EMAIL : '';
  const askRates = (f, cls) =>
    rateEmail
      ? `<a${cls ? ` class="${cls}"` : ''} href="mailto:${esc(rateEmail)}?subject=${encodeURIComponent(`Origins rates: ${f.name}`)}">Rates on request</a>`
      : 'Rates on request';
  const formatCards = KIT.formats
    .map((f) => `<div class="card format"><div class="kicker">${esc(f.channel)}</div><h3>${esc(f.name)}</h3><div class="muted">${esc(f.when)}</div><ul>${f.specs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><div class="price${f.price ? '' : ' price-open'}">${f.price ? `Price: ${esc(f.price)}` : askRates(f, 'btn btn-mint')}</div></div>`)
    .join('');
  const priceRows = KIT.formats
    .map((f) => `<tr><th scope="row">${esc(f.name)}</th><td>${esc(f.when)}</td><td class="num-cell">${f.price ? esc(f.price) : askRates(f, '')}</td></tr>`)
    .join('');

  const partners = KIT.partners.length
    ? KIT.partners
        .map((p) => {
          const img = /^\/[\w./-]+$/.test(p.logo || '') || safeUrl(p.logo) ? `<img src="${esc(p.logo)}" alt="${esc(p.name)}">` : `<b>${esc(p.name)}</b>`;
          return safeUrl(p.url) ? `<a class="logo-slot" href="${esc(safeUrl(p.url))}">${img}</a>` : `<div class="logo-slot">${img}</div>`;
        })
        .join('')
    : ['Open slot', 'Open slot', 'Open slot', 'Your logo here'].map((t) => `<div class="logo-slot logo-open">${t}</div>`).join('');

  const quotes = KIT.quotes.length
    ? `<div class="cards" style="margin-top:28px">${KIT.quotes.map((q) => `<figure class="card" style="margin:0"><blockquote style="margin:0;font-size:19px">${esc(q.quote)}</blockquote><figcaption class="muted"><b>${esc(q.name)}</b>${q.title ? ', ' + esc(q.title) : ''}</figcaption></figure>`).join('')}</div>`
    : '';

  const examples = KIT.adExamples.length
    ? `<div class="stack" style="gap:20px"><h3 style="margin:0;font-size:22px">Ad examples</h3><div class="cards">${KIT.adExamples
        .map((a) => `<figure class="card" style="margin:0"><div class="kicker">${esc(a.format)}</div>${/^\/[\w./-]+$/.test(a.image || '') ? `<img src="${esc(a.image)}" alt="">` : ''}${a.caption ? `<figcaption class="soft">${esc(a.caption)}</figcaption>` : ''}</figure>`)
        .join('')}</div></div>`
    : '';

  const R = KIT.reporting;
  const sampleHref = /^\/[\w./-]+\.pdf$/.test(R.sampleReport || '') ? R.sampleReport : '';
  const reporting = `<section class="wrap section stack" id="reporting" style="gap:28px">
<div class="stack" style="gap:8px"><div class="kicker">After it runs</div><h2 class="display">Your report</h2></div>
<p class="lede">Every newsletter sponsor gets a performance report for each placement, ${esc(R.turnaround)}. No dashboard to log into.</p>
<div class="cards cards-two">
<div class="box"><h2>The numbers</h2><ul>${R.metrics.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></div>
<div class="box box-mint"><h2>The read on your ad</h2><ul>${R.analysis.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></div>
</div>
<p class="muted" style="margin:0">${esc(R.method)}</p>
${sampleHref ? `<div class="row" style="align-items:center;gap:12px 20px"><a class="btn btn-pink" href="${esc(sampleHref)}">See a sample report (PDF)</a><span class="muted">${esc(R.sampleNote)}</span></div>` : ''}
</section>`;

  const anchors = [['#audience', 'Audience'], ['#work', 'Recent work'], ['#reach', 'Reach'], ['#formats', 'Ways to work together'], ['#reporting', 'Reporting'], ['#book', 'Contact']]
    .map(([href, label]) => `<a href="${href}">${label}</a>`)
    .join('');

  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.CONTACT_EMAIL || '') ? env.CONTACT_EMAIL : '';
  const channels = [['/newsletter', 'Origins newsletter'], ['https://www.linkedin.com/in/evanprothrohoward', 'Evan on LinkedIn'], [safeUrl(env.YOUTUBE_URL), 'YouTube']]
    .filter(([url]) => url)
    .map(([url, label]) => `<a href="${esc(url)}">${label}</a>`)
    .join('');

  return layout(env, {
    title: 'Sponsor',
    description: `Origins media kit for ${KIT.year}: the newsletter and podcast for the people building property and technology.`,
    path: '/sponsor',
    body: `<section class="wrap hero" style="padding-bottom:40px">
<div class="stack" style="gap:20px">
<div class="kicker">Media kit · ${esc(KIT.year)}</div>
<h1 class="display">Origins</h1>
<p style="margin:0;font-size:24px;font-weight:600">Newsletter and podcast · Property and technology · Hosted by Evan Howard</p>
<p class="lede">Every week, Origins tells the founders, executives and operators in property and technology who is hiring, who is moving, and how the industry’s leaders got their start.</p>
<div class="row"><a class="btn btn-pink" href="#book">Work with Origins</a><a class="btn" href="#formats">Ways to work together</a></div>
</div>
<div class="kit-host"><img class="host-photo" src="/assets/evan.jpg" alt="Evan Howard" width="260" height="260">
<p class="soft" style="margin:0"><b style="color:var(--cream)">Evan Howard</b><br>Background in enterprise sales to rental operators and proptech companies. Runs Property and Technology.</p></div>
</section>
<section class="wrap" style="padding-bottom:8px"><nav class="anchors" aria-label="On this page">${anchors}</nav></section>

<section class="wrap section stack" id="audience" style="gap:28px">
<div class="stack" style="gap:8px"><div class="kicker">Who you reach</div><h2 class="display">The audience</h2></div>
<p class="lede">People at property management software and proptech companies, and the operators who run rental portfolios and property management firms.</p>
${breakdowns ? `<div class="cards">${breakdowns}</div>${KIT.audienceSource ? `<p class="muted" style="margin:0">Source: ${esc(KIT.audienceSource)}.</p>` : ''}` : ''}
${audienceCards}
</section>

${samples ? `<section class="wrap section stack" id="work" style="gap:28px">
<div class="stack" style="gap:8px"><div class="kicker">What you appear next to</div><h2 class="display">Recent work</h2></div>
<p class="lede">Written and published by Evan. Each issue pairs leadership roles and executive moves with the stories behind them.</p>
<div class="cards">${samples}</div>
</section>` : ''}

<section class="wrap section stack" id="reach" style="gap:24px">
<div class="stack" style="gap:8px"><div class="kicker">How it performs</div><h2 class="display">The numbers</h2></div>
<div class="stats">${statTiles}</div>
<p class="muted" style="margin:0">Newsletter figures come from beehiiv’s own analytics, and each one shows the dates it covers. Screenshots available on request.</p>
<div class="row" style="font-weight:700;gap:8px 28px">${channels}</div>
</section>

<section class="wrap section stack" id="formats" style="gap:28px">
<div class="stack" style="gap:8px"><div class="kicker">Formats</div><h2 class="display">Ways to work together</h2></div>
<p class="lede">The newsletter goes out every Wednesday. Podcast episodes release in audio and on YouTube.</p>
<div class="cards">${formatCards}</div>
${examples}
<div class="table-scroll" id="pricing"><table class="prices">
<thead><tr><th scope="col">Item</th><th scope="col">Runs</th><th scope="col" class="num-cell">Cost</th></tr></thead>
<tbody>${priceRows}</tbody>
</table></div>
<ul class="soft" style="margin:0;padding-left:22px">${KIT.pricingNotes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
<div class="cards cards-two">
<div class="box box-mint"><h2>A good fit if</h2><ul><li>You sell to, or hire from, property and technology.</li><li>You want your name in front of leaders week after week.</li><li>You value being first with a growing audience.</li></ul></div>
<div class="box"><h2>Not the right fit if</h2><ul class="soft"><li>You need large reach this quarter.</li><li>You are buying on cost per click alone.</li></ul></div>
</div>
</section>

${reporting}

${KIT.showPartners ? `<section class="wrap section stack" id="partners" style="gap:24px">
<h2 class="display">${KIT.partners.length ? 'Partners' : 'Founding partners'}</h2>
${KIT.partners.length ? '' : '<p class="lede">Founding partner slots are open. The first sponsors of Origins will be named here.</p>'}
<div class="logos">${partners}</div>
${quotes}
</section>` : ''}

<section class="wrap split" id="book" style="padding-top:72px">
<form class="main formbox" action="/api/sponsor" method="post" data-api>
<div class="kicker">Contact</div>
<h2 class="display">Work with Origins</h2>
<div class="two">${field('name', 'Your name', { required: true, autocomplete: 'name' })}${field('email', 'Work email', { type: 'email', placeholder: 'you@company.com', required: true, autocomplete: 'email' })}</div>
<div class="two">${field('company', 'Company', { required: true, autocomplete: 'organization' })}${field('website', 'Company website', { type: 'url', placeholder: 'https://' })}</div>
${field('goal', 'What would you like to book, and what are you working toward?', { area: true, hint: 'Name the formats you are interested in and the goal: hiring, product awareness, a launch.' })}
${HONEYPOT}
<button class="btn btn-pink" type="submit">Send inquiry</button>
<p class="hint" role="status" aria-live="polite" style="margin:0">Evan replies to every sponsor inquiry personally.</p>
</form>
<aside>
${email ? `<div class="box box-mint"><h2>Prefer email?</h2><p><a href="mailto:${esc(email)}"><b>${esc(email).replace('@', '@<wbr>')}</b></a></p><p>Evan Howard, Property and Technology</p></div>` : ''}
<div class="box"><h2>What happens next</h2><ol class="soft"><li>Your note goes straight to Evan.</li><li>He replies with current rates and open dates.</li><li>If it is a fit, you shape the sponsorship together.</li></ol></div>
</aside>
</section>`
  });
}

function messagePage(env, status, heading, text) {
  return page(layout(env, {
    title: heading,
    description: text,
    path: '',
    body: `<section class="wrap page-head stack" style="padding-bottom:120px"><h1 class="display">${esc(heading)}</h1><p class="lede">${esc(text)}</p><div class="row"><a class="btn btn-mint" href="/">Back to Origins</a></div></section>`
  }), status);
}

// ---------- forms ----------

const FORMS = {
  guest: {
    table: 'Guest nominations',
    required: ['guest_name', 'company_title', 'email', 'why'],
    fields: { nominating: 'Nominating', guest_name: 'Guest name', company_title: 'Company and title', linkedin: 'LinkedIn', email: 'Submitter email', why: 'Why this story' },
    thanks: 'Thanks. Your nomination is in, and we read every one.'
  },
  sponsor: {
    table: 'Sponsor inquiries',
    required: ['name', 'email', 'company'],
    fields: { name: 'Name', email: 'Email', company: 'Company', website: 'Website', goal: 'Goal' },
    thanks: 'Thanks. Evan will get back to you personally.'
  }
};

async function handleForm(request, env, kind) {
  const form = FORMS[kind];
  const wantsJson = (request.headers.get('accept') || '').includes('application/json');
  const reply = (status, text) =>
    wantsJson
      ? Response.json(status < 400 ? { message: text } : { error: text }, { status })
      : messagePage(env, status, status < 400 ? 'Got it.' : 'That did not go through.', text);

  let data = {};
  try {
    data = (request.headers.get('content-type') || '').includes('application/json')
      ? await request.json()
      : Object.fromEntries(await request.formData());
  } catch {
    return reply(400, 'We could not read that form. Please try again.');
  }

  if (data.website2) return reply(200, form.thanks); // bot filled the hidden field: pretend it worked

  const record = { Status: 'New' };
  for (const [key, column] of Object.entries(form.fields)) {
    const value = String(data[key] ?? '').trim().slice(0, 3000);
    if (value) record[column] = value;
  }
  for (const key of form.required) {
    if (!record[form.fields[key]]) return reply(400, 'Please fill in every required field.');
  }
  const emailColumn = form.fields.email;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record[emailColumn])) return reply(400, 'That email address does not look right.');

  const fallback = `We could not save that just now. Please email ${env.CONTACT_EMAIL} instead.`;
  if (!env.AIRTABLE_TOKEN || !env.AIRTABLE_BASE_ID) {
    console.log('Form received but Airtable is not configured.');
    return reply(503, fallback);
  }
  try {
    const res = await fetch(`https://api.airtable.com/v0/${env.AIRTABLE_BASE_ID}/${encodeURIComponent(form.table)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.AIRTABLE_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ records: [{ fields: record }], typecast: true })
    });
    if (!res.ok) {
      console.log('Airtable rejected the record:', res.status, await res.text());
      return reply(502, fallback);
    }
  } catch (err) {
    console.log('Airtable request failed:', err.message);
    return reply(502, fallback);
  }
  return reply(200, form.thanks);
}

// Newsletter signup. With BEEHIIV_API_KEY (a Cloudflare secret) and BEEHIIV_PUBLICATION_ID set,
// the address is added to beehiiv right here. Without them, or if beehiiv says no, the visitor
// is handed to beehiiv's own subscribe page with the address filled in, so a signup is never lost.
async function handleSubscribe(request, env) {
  const wantsJson = (request.headers.get('accept') || '').includes('application/json');
  const reply = (status, text) =>
    wantsJson
      ? Response.json(status < 400 ? { message: text } : { error: text }, { status })
      : messagePage(env, status, status < 400 ? 'You’re in.' : 'That did not go through.', text);

  let data = {};
  try {
    data = (request.headers.get('content-type') || '').includes('application/json')
      ? await request.json()
      : Object.fromEntries(await request.formData());
  } catch {
    return reply(400, 'We could not read that form. Please try again.');
  }
  const thanks = 'You’re in. Look for a welcome email, then Origins every Wednesday.';
  if (data.website2) return reply(200, thanks); // bot filled the hidden field: pretend it worked

  const email = String(data.email ?? '').trim().slice(0, 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply(400, 'That email address does not look right.');

  const handOff = () => {
    const home = safeUrl(env.NEWSLETTER_URL);
    if (!home) return reply(503, `We could not sign you up just now. Please email ${env.CONTACT_EMAIL} instead.`);
    const target = `${home.replace(/\/+$/, '')}/subscribe?email=${encodeURIComponent(email)}`;
    return wantsJson ? Response.json({ redirect: target }) : Response.redirect(target, 303);
  };

  if (!env.BEEHIIV_API_KEY || !env.BEEHIIV_PUBLICATION_ID) return handOff();
  try {
    const res = await fetch(`https://api.beehiiv.com/v2/publications/${encodeURIComponent(env.BEEHIIV_PUBLICATION_ID)}/subscriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.BEEHIIV_API_KEY}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        email,
        reactivate_existing: true,
        send_welcome_email: true,
        utm_source: 'origins-site',
        utm_medium: 'website',
        referring_site: safeUrl(env.SITE_URL) || new URL(request.url).origin
      })
    });
    if (!res.ok) {
      console.log('beehiiv rejected the signup:', res.status, (await res.text()).slice(0, 300));
      return handOff();
    }
  } catch (err) {
    console.log('beehiiv request failed:', err.message);
    return handOff();
  }
  return reply(200, thanks);
}

function sitemap(env, origin, episodes, issues) {
  const site = (safeUrl(env.SITE_URL) || origin).replace(/\/+$/, '');
  const entry = (path, date) => `<url><loc>${esc(site + path)}</loc>${date && !isNaN(date) ? `<lastmod>${date.toISOString().slice(0, 10)}</lastmod>` : ''}</url>`;
  const urls = [
    entry('/', issues[0]?.date), entry('/newsletter', issues[0]?.date), entry('/episodes', episodes[0]?.date),
    entry('/about'), entry('/guest'), entry('/sponsor'),
    ...issues.map((i) => entry(`/newsletter/${i.slug}`, i.date)),
    ...episodes.map((e) => entry(`/episodes/${e.slug}`, e.date))
  ];
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`, {
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=600' }
  });
}

// ---------- router ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'POST') {
      if (path === '/api/guest') return handleForm(request, env, 'guest');
      if (path === '/api/sponsor') return handleForm(request, env, 'sponsor');
      if (path === '/api/subscribe') return handleSubscribe(request, env);
      return new Response('Not found', { status: 404 });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });

    if (path === '/robots.txt') {
      const site = (safeUrl(env.SITE_URL) || url.origin).replace(/\/+$/, '');
      return new Response(env.SITE_LIVE === 'true' ? `User-agent: *\nAllow: /\nSitemap: ${site}/sitemap.xml\n` : 'User-agent: *\nDisallow: /\n', { headers: { 'content-type': 'text/plain' } });
    }
    if (path === '/about') return page(aboutPage(env));
    if (path === '/guest') return page(guestPage(env));
    // A quick way to see whether the LinkedIn number is coming from the sheet ("sheet") or from
    // the number written in KIT ("fallback").
    if (path === '/api/stats') {
      return Response.json({ emailSubscribers: KIT.subscriberCount, emailAsOf: KIT.subscriberCountAsOf, linkedin: await getLinkedinSubscribers(env, ctx) }, { headers: { 'cache-control': 'no-store' } });
    }
    if (path === '/sponsor') {
      const [issues, linkedin] = await Promise.all([getIssues(env, ctx, request), getLinkedinSubscribers(env, ctx)]);
      return page(sponsorPage(env, { issueCount: issues.length, linkedin }));
    }
    if (path === '/rss' || path === '/feed') return Response.redirect(env.FEED_URL, 302);

    if (path === '/newsletter' || path.startsWith('/newsletter/')) {
      const issues = await getIssues(env, ctx, request);
      if (path === '/newsletter') return page(newsletterPage(env, issues));
      const slug = path.slice('/newsletter/'.length).toLowerCase();
      const issue = issues.find((i) => i.slug === slug);
      if (issue) {
        if (path !== `/newsletter/${issue.slug}`) return Response.redirect(new URL(`/newsletter/${issue.slug}`, url).toString(), 301);
        const html = await issuePage(env, request, issues, issue);
        if (html) return page(html);
      }
      return messagePage(env, 404, 'Issue not found.', 'That issue is not here. Every issue is listed on the newsletter page.');
    }

    if (path === '/sitemap.xml') {
      const [episodes, issues] = await Promise.all([getEpisodes(env, ctx), getIssues(env, ctx, request)]);
      return sitemap(env, url.origin, episodes, issues);
    }

    if (path === '/') {
      const [episodes, issues] = await Promise.all([getEpisodes(env, ctx), getIssues(env, ctx, request)]);
      return page(homePage(env, episodes, issues));
    }

    if (path === '/episodes' || path.startsWith('/episodes/')) {
      const episodes = await getEpisodes(env, ctx);
      if (path === '/episodes') return page(episodesPage(env, episodes));

      // /episodes/3-anything matches episode 3, so a retitled episode keeps its old links.
      const number = parseInt(path.slice('/episodes/'.length), 10);
      const ep = episodes.find((e) => e.number === number);
      if (ep) {
        if (path !== `/episodes/${ep.slug}`) return Response.redirect(new URL(`/episodes/${ep.slug}`, url).toString(), 301);
        const extras = await getExtras(env, request, ep.number);
        if (!extras.youtubeId) extras.youtubeId = matchVideo(ep, await getVideos(env, ctx));
        return page(episodePage(env, episodes, ep, extras));
      }
    }
    return messagePage(env, 404, 'Nothing here.', 'That page does not exist. Head back to the home page.');
  }
};
