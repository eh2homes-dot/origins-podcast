# Origins site

The website for **Origins: Where Leaders Got Their Start**, the home of the newsletter and the podcast.

- `src/worker.js` builds every page and handles the forms. Newsletter issues and podcast episodes both come from beehiiv feeds, so sending an issue or publishing an episode in beehiiv creates its page here (within about 10 minutes).
- `public/` holds the styles, the cover art, and the optional per-episode extras.
- `wrangler.jsonc` holds the settings: links, the feed address, and the launch switch.
- There is no build step. Every push to `main` republishes the site once the repo is connected in Cloudflare.

## Newsletter

- `/newsletter` is the newsletter's home page: signup, what is in each issue, and every issue.
- `/newsletter/<slug>` is one issue, in full. The slug is the same as the end of the issue's beehiiv address. The page is rebuilt from the feed with only plain content kept (text, links, images, YouTube videos), so beehiiv's styling and footer do not carry over. Issue styling lives at the bottom of `public/styles.css` (the `.issue` rules).
- Each issue page names itself as the original (canonical) address, and `/sitemap.xml` lists every issue and episode.
- **Saved copies.** Once a day, `.github/workflows/archive-issues.yml` runs `scripts/archive-issues.mjs`, which saves every issue in the feed to `public/data/issues/` and commits any new ones. An issue that later drops out of beehiiv's feed keeps its page here, served from its saved copy, and the pages keep working if the feed is unreachable. Nothing in that folder is ever deleted automatically. To run it by hand: GitHub → Actions → "Save newsletter issues" → Run workflow.
- The beehiiv site still exists for "read online" links in emails and for unsubscribe and preferences pages.

### Signup forms

The signup forms post to `/api/subscribe`. To add subscribers straight into beehiiv, create an API key in beehiiv (Settings → API) and add it in Cloudflare: Worker → Settings → Variables and Secrets → add a secret named `BEEHIIV_API_KEY`. Until it is set, or if beehiiv turns a signup down, the visitor is sent to beehiiv's own subscribe page with their address filled in.

## Episode videos

Each episode's YouTube video is found automatically. The site reads the channel's public feed and matches a video to an episode by title (the "[Hook] | Origin Stories: [Name]" format), so there are no links to paste. Shorts are never matched. The daily job saves each match into `public/data/episodes/<number>.json` so it stays after the video leaves YouTube's short feed. If a match is ever wrong or missing, put the right `youtubeId` in that file and it wins. The guest's name on the episode page is read from the title the same way.

## Adding the extras for an episode

The feed gives each episode its title, description, date, audio and runtime. Everything else is optional and lives in one file per episode:

`public/data/episodes/<episode number>.json` (for episode 1: `public/data/episodes/1.json`)

Copy `public/data/episodes/example.json`, rename it, and fill in what you have. Leave out anything you don't have and that section simply doesn't show.

| Key | What it adds |
| --- | --- |
| `youtubeId` | The video at the top of the page. It is the part after `v=` in the YouTube link. Without it the page shows an audio player. |
| `tags` | Topic tags under the title. |
| `guest` | Name, title, company, LinkedIn, and a photo (put the image in `public/assets/guests/`). |
| `chapters` | Timestamps that jump to that point in the video. |
| `notes` | Bullet points under the show notes. |
| `transcript` | The collapsible full transcript. |
| `roles` | The roles from that week's jobs roundup. |

## Settings (`wrangler.jsonc`)

- `SITE_URL`: the site's own address, used for canonical links and the sitemap.
- `NEWSLETTER_FEED_URL`: the beehiiv newsletter feed the issue pages are built from.
- `BEEHIIV_PUBLICATION_ID`: the beehiiv publication the signup forms add subscribers to.
- `SITE_LIVE`: `"false"` until launch day. While false, search engines are told not to list the site. Set to `"true"` to launch.
- `SPOTIFY_URL`, `APPLE_URL`: empty until the show is approved. The buttons appear once these are filled in.
- `AIRTABLE_BASE_ID`: the Podcast base that receives form submissions.

## Forms

"Be a guest" and "Sponsor" save a row to the Podcast base in Airtable (tables `Guest nominations` and `Sponsor inquiries`). An Airtable automation on each table sends the notification email.

The Airtable access token is a secret and is **not** in this repo. Add it in Cloudflare: Worker → Settings → Variables and Secrets → add a secret named `AIRTABLE_TOKEN`. Until it is set, the forms tell people to email instead.
