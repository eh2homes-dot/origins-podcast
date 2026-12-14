// Saves every issue in the Origins newsletter feed into public/data/issues/, so each issue
// keeps its page on the site even after beehiiv drops it from the feed.
//
//   public/data/issues/<slug>.json   one issue in full (title, summary, date, link, HTML)
//   public/data/issues/index.json    every saved issue, newest first, without the HTML
//
// Run by .github/workflows/archive-issues.yml once a day. It only adds or updates files and
// never deletes one. To run it by hand: node scripts/archive-issues.mjs
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseIssues } from '../src/worker.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = path.join(root, 'public', 'data', 'issues');

// The feed address comes from wrangler.jsonc so there is one place to change it.
const config = await readFile(path.join(root, 'wrangler.jsonc'), 'utf8');
const feedUrl = process.env.NEWSLETTER_FEED_URL || (config.match(/"NEWSLETTER_FEED_URL":\s*"([^"]+)"/) || [])[1];
if (!feedUrl) throw new Error('No NEWSLETTER_FEED_URL found in wrangler.jsonc');

const res = await fetch(feedUrl, { headers: { 'user-agent': 'origins-site-archive' } });
if (!res.ok) throw new Error(`Feed answered ${res.status}`);
const issues = parseIssues(await res.text()).filter((issue) => /^[a-z0-9][a-z0-9-]*$/.test(issue.slug) && !isNaN(issue.date));
if (!issues.length) throw new Error('The feed had no issues in it. Nothing was changed.');

await mkdir(dir, { recursive: true });
const write = async (file, data) => {
  const next = JSON.stringify(data, null, 2) + '\n';
  const prev = await readFile(file, 'utf8').catch(() => '');
  if (prev === next) return false;
  await writeFile(file, next);
  return true;
};

let changed = 0;
for (const issue of issues) {
  const saved = { slug: issue.slug, title: issue.title, summary: issue.summary, date: issue.date.toISOString(), link: issue.link, html: issue.html };
  if (await write(path.join(dir, `${issue.slug}.json`), saved)) changed += 1;
}

// Rebuild the index from every saved file, so issues that have left the feed stay listed.
const index = [];
for (const name of (await readdir(dir)).filter((n) => n.endsWith('.json') && n !== 'index.json')) {
  const { slug, title, summary, date, link } = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
  if (slug && title && date) index.push({ slug, title, summary: summary || '', date, link: link || '' });
}
index.sort((a, b) => new Date(b.date) - new Date(a.date));
await write(path.join(dir, 'index.json'), index);

console.log(`Feed has ${issues.length} issues. ${changed} saved or updated. ${index.length} issues saved in total.`);
