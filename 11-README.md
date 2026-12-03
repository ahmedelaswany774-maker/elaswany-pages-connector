<div dir="rtl">

# Elaswany Pages — كونكتور Muse

**Elaswany Studios — نظم وتشغيل: البريمو**

</div>

Muse connector (remote MCP server, OAuth 2.1 + PKCE) that links Meta Muse to the
Facebook pages managed by **Elaswany Studios**. v1 is read-only:

- `get_pages_report` — page insights (impressions, reach, engaged users, followers) with top posts.
- `list_unreplied_comments` — comments on recent posts with no page reply yet.
- `get_post_insights` — detailed metrics for one post.

Live endpoint: https://connector.elaswanystudios.dpdns.org/mcp

## Run

    npm install
    npm run build
    PUBLIC_BASE_URL=https://<host> CONNECTOR_CLIENT_ID=... CONNECTOR_CLIENT_SECRET=... \
    CONNECTOR_REDIRECT_URIS=https://<client-callback> FB_PAGE_TOKEN=... node dist/main.js

Without `FB_PAGE_TOKEN` the server runs on a built-in demo page service (development).
`npm test` runs the full suite (OAuth flow, tools, mocked Graph API).

---

Signature: **Elaswany Studios — نظم وتشغيل: البريمو** · December 3, 2026 · see [SIGNATURE.md](SIGNATURE.md)
