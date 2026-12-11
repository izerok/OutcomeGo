# X Public Search

`x-search` is a self-hosted-friendly OutcomeGo plugin for legally reading and monitoring **public X (Twitter) content** without registering an X Developer Console app or maintaining OAuth 2.0 user sessions.

## Two operating modes

1. **Free `oembed_only` mode (no API key required)**
   - Calls X's official public oEmbed endpoint (`https://publish.twitter.com/oembed`) to read individual public X post URLs or status IDs at zero cost.
2. **Full `x_search` mode (`XAI_API_KEY` configured)**
   - Uses xAI's official Responses API (`POST {XAI_BASE_URL}/responses`) with the built-in `x_search` tool for live public post search, trending topic summaries, keyword/handle/popularity filtering, and incremental watch rules.

## Features

- **Read public posts (`read_public_post`)**: Free oEmbed lookup with optional xAI discussion context.
- **Filtered public search (`search_x_posts`)**: Filter by keywords (`any`/`all`), exclude keywords, allowed/excluded X handles (up to 20), date range (`fromDate`/`toDate`), language hint, optional image/video understanding, and popularity filters (`popularityLevel` + `minLikes`/`minReposts`/`minReplies`/`minViews`).
- **Trending topics (`get_x_trends`)**: Summarize hot X discussions by topic, region, and time window (`24h`/`3d`/`7d`) with clickable post links.
- **Persistent watch rules & periodic digests (`upsert_watch_rule`, `list_watch_rules`, `delete_watch_rule`, `check_watch_rules`)**:
  - Watch rules and bounded deduplication cursors (`lastCheckedAt` + up to 500 `seenPostIds` per rule) are persisted atomically in `$OPENTEAM_PLUGIN_STATE_DIR/state.json`.
  - Pair with OutcomeGo's built-in `UpdateRoutine` tool to fetch only **new** matching posts on a fixed schedule and push concise summaries.

## Engagement metric transparency

xAI's `x_search` tool does not expose a hard server-side `min_likes` filter parameter. This connector requests structured engagement metrics when observable, applies deterministic local filtering to reject any post whose reported metric is below your threshold, and transparently labels each post as `metricStatus: "verified"` or `"unverified"` (with an optional `strictPopularityMetrics: true` flag to drop unverified items).

## Scope & compliance

This plugin accesses only public X data through official first-party endpoints (`publish.twitter.com/oembed` and xAI `x_search`). It does not post, reply, like, follow, read DMs, or access private accounts, and does not use unofficial scraping or browser cookies.
