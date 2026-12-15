// Saves each episode's YouTube video id into public/data/episodes/<number>.json, so the video
// stays on the episode page after it drops out of YouTube's feed (which only lists recent uploads).
// A video is matched to an episode by title; see matchVideo in src/worker.js. The audio-only
// copies in the show's podcast playlist (YOUTUBE_PODCAST_PLAYLIST) are never matched.
//
// Run by .github/workflows/archive-issues.yml once a day. It only ever adds a youtubeId to an
// episode that has none: anything already in an episode's file is left exactly as it is.
// To run it by hand: node scripts/archive-videos.mjs
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseFeed, parseVideos, matchVideo, withoutPodcastCopies, podcastPlaylistFeed } from '../src/worker.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = path.join(root, 'public', 'data', 'episodes');
const config = await readFile(path.join(root, 'wrangler.jsonc'), 'utf8');
const setting = (name) => process.env[name] || (config.match(new RegExp(`"${name}":\\s*"([^"]+)"`)) || [])[1] || '';

const channel = (setting('YOUTUBE_URL').match(/\/channel\/(UC[\w-]{10,})/) || [])[1];
const videosUrl = process.env.YOUTUBE_FEED_URL || (channel ? `https://www.youtube.com/feeds/videos.xml?channel_id=${channel}` : '');
const get = async (url) => {
  const res = await fetch(url, { headers: { 'user-agent': 'origins-site-archive' } });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.text();
};

let episodes, videos;
try {
  if (!videosUrl) throw new Error('No YouTube channel found in YOUTUBE_URL');
  [episodes, videos] = [parseFeed(await get(setting('FEED_URL'))), parseVideos(await get(videosUrl))];
  const copiesUrl = podcastPlaylistFeed({ YOUTUBE_PODCAST_PLAYLIST: setting('YOUTUBE_PODCAST_PLAYLIST') });
  if (copiesUrl) {
    const copies = parseVideos(await get(copiesUrl));
    if (!copies.length) throw new Error('The podcast playlist feed came back empty');
    videos = withoutPodcastCopies(videos, copies);
  }
} catch (err) {
  // A feed being down for a day is not worth a failed run; the next run tries again.
  console.log(`Skipped: ${err.message}`);
  process.exit(0);
}

await mkdir(dir, { recursive: true });
let saved = 0;
for (const episode of episodes) {
  const file = path.join(dir, `${episode.number}.json`);
  let data = {};
  try { data = JSON.parse(await readFile(file, 'utf8')); } catch { /* no file yet */ }
  if (data.youtubeId) continue;
  const id = matchVideo(episode, videos);
  if (!id) { console.log(`EP ${episode.number}: no matching video yet (${episode.title})`); continue; }
  await writeFile(file, JSON.stringify({ youtubeId: id, ...data, youtubeId: id }, null, 2) + '\n');
  console.log(`EP ${episode.number}: saved video ${id}`);
  saved += 1;
}
console.log(`${episodes.length} episodes, ${videos.length} videos in the feed, ${saved} newly matched.`);
