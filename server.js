// src/app.ts
import Fastify from "fastify";
import { hostHeaderValidation, localhostOriginValidation } from "@modelcontextprotocol/fastify";
import { buildOAuthProtectedResourceMetadata, oauthMetadataResponse } from "@modelcontextprotocol/server";

// src/config.ts
var READ_SCOPE = "pages:read";
var CONNECTOR_USER_ID = "elaswany-studios";
var DEV_CLIENT_ID = "elaswany-pages-dev";
var DEV_CLIENT_SECRET = "dev-only-secret-change-me";
var DEV_REDIRECT_URI = "http://127.0.0.1:8976/callback";
function configFromEnv(env = process.env) {
  const production = env["NODE_ENV"] === "production";
  const port2 = Number(env["PORT"] ?? "3000");
  const host2 = env["HOST"] ?? "0.0.0.0";
  const required = (name, fallback) => {
    const value = env[name];
    if (value) return value;
    if (production) throw new Error(`${name} is required when NODE_ENV=production`);
    return fallback;
  };
  const configuredUrl = env["PUBLIC_BASE_URL"];
  if (production && !configuredUrl) throw new Error("PUBLIC_BASE_URL is required when NODE_ENV=production");
  const publicUrl = new URL(configuredUrl || `http://127.0.0.1:${port2}`);
  const baseUrl = publicUrl.origin;
  if (!["https:", "http:"].includes(publicUrl.protocol) || publicUrl.href !== `${baseUrl}/`) {
    throw new Error("PUBLIC_BASE_URL must be an HTTP or HTTPS origin.");
  }
  if (production && publicUrl.protocol !== "https:") throw new Error("PUBLIC_BASE_URL must use HTTPS in production.");
  const redirectUris = required("CONNECTOR_REDIRECT_URIS", DEV_REDIRECT_URI).split(",").map((uri) => uri.trim()).filter(Boolean);
  if (redirectUris.length === 0 || redirectUris.some((uri) => {
    const redirect = new URL(uri);
    return redirect.hash || redirect.username || redirect.password || redirect.protocol !== "https:" && (production || redirect.protocol !== "http:");
  })) throw new Error("CONNECTOR_REDIRECT_URIS must contain valid callback URLs (HTTPS in production).");
  const clientId = required("CONNECTOR_CLIENT_ID", DEV_CLIENT_ID);
  const clientSecret = required("CONNECTOR_CLIENT_SECRET", DEV_CLIENT_SECRET);
  if (production && clientSecret === DEV_CLIENT_SECRET) throw new Error("Set a unique CONNECTOR_CLIENT_SECRET in production.");
  if (production && !env["FB_PAGE_TOKEN"]) throw new Error("FB_PAGE_TOKEN is required when NODE_ENV=production");
  return {
    host: host2,
    port: port2,
    fbToken: env["FB_PAGE_TOKEN"],
    fbPageIds: (env["FB_PAGE_IDS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    fbApiVersion: env["FB_API_VERSION"] ?? "v21.0",
    config: {
      baseUrl,
      clients: [{ clientId, clientSecret, redirectUris }],
      now: Date.now,
      codeTtlSeconds: 120,
      tokenTtlSeconds: 3600
    }
  };
}

// src/fb/service.ts
var FbError = class extends Error {
  constructor(message, code, rateLimited, authFailed) {
    super(message);
    this.code = code;
    this.rateLimited = rateLimited;
    this.authFailed = authFailed;
  }
  code;
  rateLimited;
  authFailed;
};
var GRAPH_RATE_CODES = /* @__PURE__ */ new Set([4, 17, 32, 613, 80004]);
var GRAPH_AUTH_CODES = /* @__PURE__ */ new Set([190, 102, 104]);
var FacebookService = class {
  constructor(token, apiVersion = "v21.0", fetchImpl = (url) => fetch(url)) {
    this.token = token;
    this.apiVersion = apiVersion;
    this.fetchImpl = fetchImpl;
  }
  token;
  apiVersion;
  fetchImpl;
  url(path, params) {
    const u = new URL(`https://graph.facebook.com/${this.apiVersion}/${path.replace(/^\//, "")}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    u.searchParams.set("access_token", this.token);
    return u.toString();
  }
  async get(path, params = {}) {
    const resp = await this.fetchImpl(this.url(path, params));
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || body?.error) {
      const err = body?.error ?? {};
      const code = typeof err.code === "number" ? err.code : null;
      throw new FbError(
        err.message ?? `Graph API error (HTTP ${resp.status})`,
        code,
        code !== null && GRAPH_RATE_CODES.has(code),
        code !== null && GRAPH_AUTH_CODES.has(code) || resp.status === 401 || resp.status === 403
      );
    }
    return body;
  }
  /** Pages visible to the configured token. Page token + FB_PAGE_IDS fallback is handled by the factory. */
  async listPages() {
    const data = await this.get("me/accounts", { fields: "id,name,followers_count", limit: "100" });
    return (data.data ?? []).map((p) => ({ id: p.id, name: p.name, followers: p.followers_count ?? null }));
  }
  insightValues(data) {
    const out = {};
    for (const item of data?.data ?? []) {
      const value = item?.values?.[0]?.value;
      out[item.name] = typeof value === "number" ? value : null;
    }
    return out;
  }
  async safeInsights(id, metrics, period) {
    const params = { metric: metrics.join(",") };
    if (period) params.period = period;
    try {
      return this.insightValues(await this.get(`${id}/insights`, params));
    } catch (error) {
      if (error instanceof FbError && metrics.length > 1) {
        return this.safeInsights(id, metrics.slice(0, 1), period);
      }
      throw error;
    }
  }
  async postInsights(postId) {
    const post = await this.get(postId, { fields: "message,created_time,shares" });
    const metrics = await this.safeInsights(postId, [
      "post_impressions",
      "post_impressions_unique",
      "post_engaged_users",
      "post_clicks",
      "post_reactions_by_type_total"
    ]);
    let commentsCount = null;
    try {
      const comments = await this.get(`${postId}/comments`, { summary: "true", limit: "0" });
      commentsCount = comments?.summary?.total_count ?? null;
    } catch {
      commentsCount = null;
    }
    const reactionsRaw = metrics["post_reactions_by_type_total"];
    return {
      postId,
      createdTime: post.created_time ?? null,
      messageExcerpt: typeof post.message === "string" ? post.message.slice(0, 160) : null,
      impressions: metrics["post_impressions"] ?? null,
      reach: metrics["post_impressions_unique"] ?? null,
      engagedUsers: metrics["post_engaged_users"] ?? null,
      clicks: metrics["post_clicks"] ?? null,
      reactions: reactionsRaw && typeof reactionsRaw === "object" ? reactionsRaw : null,
      commentsCount,
      sharesCount: post.shares?.count ?? null
    };
  }
  async pageReport(pageId, period) {
    const page = await this.get(pageId, { fields: "name,followers_count" });
    const metrics = await this.safeInsights(pageId, ["page_impressions", "page_impressions_unique", "page_engaged_users"], period);
    const posts = await this.get(`${pageId}/posts`, { fields: "id,message,created_time", limit: "5" });
    const topPosts = [];
    for (const p of posts.data ?? []) {
      try {
        topPosts.push(await this.postInsights(p.id));
      } catch {
      }
    }
    topPosts.sort((a, b) => (b.impressions ?? 0) - (a.impressions ?? 0));
    return {
      pageId,
      name: page.name ?? pageId,
      followers: page.followers_count ?? null,
      period,
      impressions: metrics["page_impressions"] ?? null,
      reach: metrics["page_impressions_unique"] ?? null,
      engagedUsers: metrics["page_engaged_users"] ?? null,
      topPosts
    };
  }
  async unrepliedComments(pageId, sinceIso, limit) {
    const sinceSec = Math.floor(new Date(sinceIso).getTime() / 1e3);
    const posts = await this.get(`${pageId}/posts`, {
      fields: "id,message,created_time",
      since: String(sinceSec),
      limit: "50"
    });
    const out = [];
    for (const post of posts.data ?? []) {
      if (out.length >= limit) break;
      const comments = await this.get(`${post.id}/comments`, {
        fields: "id,from,message,created_time,permalink_url,comments{from,id}",
        limit: "100"
      });
      for (const c of comments.data ?? []) {
        if (out.length >= limit) break;
        if (c.from?.id === pageId) continue;
        const replies = c.comments?.data ?? [];
        const pageReplied = replies.some((r) => r.from?.id === pageId);
        if (pageReplied) continue;
        out.push({
          commentId: c.id,
          postId: post.id,
          postExcerpt: typeof post.message === "string" ? post.message.slice(0, 120) : null,
          commenterName: c.from?.name ?? null,
          message: typeof c.message === "string" ? c.message : null,
          createdTime: c.created_time,
          permalink: c.permalink_url ?? null
        });
      }
    }
    return out;
  }
};

// src/fb/mock.ts
var DEMO_PAGE_ID = "page-demo-1";
var MockPagesService = class {
  async listPages() {
    return [
      { id: DEMO_PAGE_ID, name: "\u0635\u0641\u062D\u0629 \u062A\u0642\u0646\u064A \u0627\u0644\u062A\u062C\u0631\u064A\u0628\u064A\u0629", followers: 128 },
      { id: "page-demo-2", name: "Elaswany Studios Demo", followers: 57 }
    ];
  }
  async pageReport(pageId, period) {
    return {
      pageId,
      name: pageId === DEMO_PAGE_ID ? "\u0635\u0641\u062D\u0629 \u062A\u0642\u0646\u064A \u0627\u0644\u062A\u062C\u0631\u064A\u0628\u064A\u0629" : "Elaswany Studios Demo",
      followers: 128,
      period,
      impressions: 4120,
      reach: 2980,
      engagedUsers: 312,
      topPosts: [await this.postInsights(`${pageId}_post_1`)]
    };
  }
  async postInsights(postId) {
    return {
      postId,
      createdTime: "2026-12-01T15:00:00+0000",
      messageExcerpt: "\u0645\u0646\u0634\u0648\u0631 \u062A\u062C\u0631\u064A\u0628\u064A \u0639\u0646 \u0625\u0639\u062F\u0627\u062F\u0627\u062A \u0627\u0644\u0634\u062D\u0646 \u0627\u0644\u0635\u062D\u064A\u062D\u0629",
      impressions: 983,
      reach: 870,
      engagedUsers: 96,
      clicks: 41,
      reactions: { like: 30, love: 5, haha: 1, wow: 2, sad: 0, angry: 0 },
      commentsCount: 7,
      sharesCount: 3
    };
  }
  async unrepliedComments(pageId, _sinceIso, limit) {
    const all = [
      {
        commentId: "c1",
        postId: `${pageId}_post_1`,
        postExcerpt: "\u0645\u0646\u0634\u0648\u0631 \u062A\u062C\u0631\u064A\u0628\u064A \u0639\u0646 \u0625\u0639\u062F\u0627\u062F\u0627\u062A \u0627\u0644\u0634\u062D\u0646 \u0627\u0644\u0635\u062D\u064A\u062D\u0629",
        commenterName: "\u0645\u0633\u062A\u062E\u062F\u0645 \u062A\u062C\u0631\u064A\u0628\u064A",
        message: "\u064A\u0646\u0641\u0639 \u0639\u0644\u0649 \u0645\u0648\u062F\u064A\u0644 2023\u061F",
        createdTime: "2026-12-01T17:20:00+0000",
        permalink: "https://facebook.com/demo/c1"
      },
      {
        commentId: "c2",
        postId: `${pageId}_post_1`,
        postExcerpt: "\u0645\u0646\u0634\u0648\u0631 \u062A\u062C\u0631\u064A\u0628\u064A \u0639\u0646 \u0625\u0639\u062F\u0627\u062F\u0627\u062A \u0627\u0644\u0634\u062D\u0646 \u0627\u0644\u0635\u062D\u064A\u062D\u0629",
        commenterName: "\u0632\u0627\u0626\u0631",
        message: "\u0627\u0644\u0641\u064A\u062F\u064A\u0648 \u0648\u0627\u0642\u0641 \u0639\u0646\u062F 0:44",
        createdTime: "2026-12-01T18:02:00+0000",
        permalink: "https://facebook.com/demo/c2"
      }
    ];
    return all.slice(0, limit);
  }
};

// src/mcp.ts
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import {
  fromJsonSchema as fromJsonSchema2,
  McpServer,
  OAuthError,
  OAuthErrorCode,
  bearerAuthChallengeResponse,
  verifyBearerToken
} from "@modelcontextprotocol/server";

// src/tools.ts
import { fromJsonSchema } from "@modelcontextprotocol/server";
var SIGNATURE_FOOTER = "\n\n\u2014 Elaswany Studios \xB7 \u0646\u0638\u0645 \u0648\u062A\u0634\u063A\u064A\u0644: \u0627\u0644\u0628\u0631\u064A\u0645\u0648";
var PAGES_REPORT_TOOL = "get_pages_report";
var UNREPLIED_COMMENTS_TOOL = "list_unreplied_comments";
var POST_INSIGHTS_TOOL = "get_post_insights";
var str = { type: "string" };
var nullableStr = { anyOf: [str, { type: "null" }] };
var nullableNum = { anyOf: [{ type: "number" }, { type: "null" }] };
var postInsightsJson = {
  type: "object",
  additionalProperties: false,
  required: ["postId", "createdTime", "messageExcerpt", "impressions", "reach", "engagedUsers", "clicks", "reactions", "commentsCount", "sharesCount"],
  properties: {
    postId: str,
    createdTime: nullableStr,
    messageExcerpt: nullableStr,
    impressions: nullableNum,
    reach: nullableNum,
    engagedUsers: nullableNum,
    clicks: nullableNum,
    reactions: { anyOf: [{ type: "object", additionalProperties: { type: "number" } }, { type: "null" }] },
    commentsCount: nullableNum,
    sharesCount: nullableNum
  }
};
var postInsightsSchema = fromJsonSchema(postInsightsJson);
var pagesReportOutput = fromJsonSchema({
  type: "object",
  additionalProperties: false,
  required: ["pages"],
  properties: {
    pages: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["pageId", "name", "followers", "period", "impressions", "reach", "engagedUsers", "topPosts"],
        properties: {
          pageId: str,
          name: str,
          followers: nullableNum,
          period: str,
          impressions: nullableNum,
          reach: nullableNum,
          engagedUsers: nullableNum,
          topPosts: { type: "array", items: postInsightsJson }
        }
      }
    }
  }
});
var unrepliedCommentsOutput = fromJsonSchema({
  type: "object",
  additionalProperties: false,
  required: ["comments"],
  properties: {
    comments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["commentId", "postId", "postExcerpt", "commenterName", "message", "createdTime", "permalink"],
        properties: {
          commentId: str,
          postId: str,
          postExcerpt: nullableStr,
          commenterName: nullableStr,
          message: nullableStr,
          createdTime: str,
          permalink: nullableStr
        }
      }
    }
  }
});
function requireReadScope(authInfo) {
  if (!authInfo?.scopes.includes(READ_SCOPE)) {
    return { isError: true, content: [{ type: "text", text: `This tool requires the ${READ_SCOPE} scope.` }] };
  }
  return null;
}
function fail(error) {
  if (error instanceof FbError) {
    if (error.authFailed) {
      return { isError: true, content: [{ type: "text", text: "Facebook access token is expired or lacks permission. The page admin must renew it before this tool can run." }] };
    }
    if (error.rateLimited) {
      return { isError: true, content: [{ type: "text", text: "Facebook rate limit reached. Try again in a few minutes." }] };
    }
    return { isError: true, content: [{ type: "text", text: `Facebook error: ${error.message}` }] };
  }
  return { isError: true, content: [{ type: "text", text: "Unexpected connector error." }] };
}
async function getPagesReport(service, authInfo, args) {
  const denied = requireReadScope(authInfo);
  if (denied) return denied;
  try {
    const period = args.period ?? "week";
    const targets = args.page_ids?.length ? args.page_ids.map((id) => ({ id })) : await service.listPages();
    const pages = [];
    for (const t of targets) {
      pages.push(await service.pageReport(t.id, period));
    }
    const names = pages.map((p) => `${p.name}: ${p.impressions ?? 0} impressions, ${p.followers ?? "?"} followers`).join("; ");
    return {
      content: [{ type: "text", text: (pages.length ? `Report (${period}) \u2014 ${names}` : "No pages are available to this token.") + SIGNATURE_FOOTER }],
      structuredContent: { pages }
    };
  } catch (error) {
    return fail(error);
  }
}
async function listUnrepliedComments(service, authInfo, args) {
  const denied = requireReadScope(authInfo);
  if (denied) return denied;
  try {
    const since = args.since ?? new Date(Date.now() - 7 * 24 * 3600 * 1e3).toISOString();
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    const comments = await service.unrepliedComments(args.page_id, since, limit);
    return {
      content: [{ type: "text", text: (comments.length ? `${comments.length} unreplied comments since ${since}.` : "Every comment in that window has a page reply.") + SIGNATURE_FOOTER }],
      structuredContent: { comments }
    };
  } catch (error) {
    return fail(error);
  }
}
async function getPostInsights(service, authInfo, args) {
  const denied = requireReadScope(authInfo);
  if (denied) return denied;
  try {
    const insights = await service.postInsights(args.post_id);
    return {
      content: [{ type: "text", text: `Post ${args.post_id}: ${insights.impressions ?? "?"} impressions, ${insights.engagedUsers ?? "?"} engaged users.` + SIGNATURE_FOOTER }],
      structuredContent: insights
    };
  } catch (error) {
    return fail(error);
  }
}

// src/mcp.ts
var PRM_PATH = "/.well-known/oauth-protected-resource";
var pagesReportInput = fromJsonSchema2({
  type: "object",
  additionalProperties: false,
  properties: {
    period: { enum: ["day", "week", "days_28"] },
    page_ids: { type: "array", items: { type: "string" } }
  }
});
var unrepliedCommentsInput = fromJsonSchema2({
  type: "object",
  additionalProperties: false,
  required: ["page_id"],
  properties: {
    page_id: { type: "string" },
    since: { type: "string", format: "date-time" },
    limit: { type: "integer", minimum: 1, maximum: 200 }
  }
});
var postInsightsInput = fromJsonSchema2({
  type: "object",
  additionalProperties: false,
  required: ["post_id"],
  properties: { post_id: { type: "string" } }
});
function createMcpServer(pages) {
  const server = new McpServer({ name: "elaswany-pages", version: "1.0.0" });
  server.registerTool(
    PAGES_REPORT_TOOL,
    {
      title: "Facebook pages report",
      description: "Reads impressions, reach, engaged users and follower counts for the connected Facebook pages over a day, week or 28 days, with the top five posts per page. Operated by Elaswany Studios \u2014 \u0646\u0638\u0645 \u0648\u062A\u0634\u063A\u064A\u0644: \u0627\u0644\u0628\u0631\u064A\u0645\u0648.",
      inputSchema: pagesReportInput,
      outputSchema: pagesReportOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (args, ctx) => getPagesReport(pages, ctx.http?.authInfo, args)
  );
  server.registerTool(
    UNREPLIED_COMMENTS_TOOL,
    {
      title: "Unreplied page comments",
      description: "Lists comments on a Facebook page's recent posts that the page has not replied to, with commenter name, text, time and permalink. Operated by Elaswany Studios \u2014 \u0646\u0638\u0645 \u0648\u062A\u0634\u063A\u064A\u0644: \u0627\u0644\u0628\u0631\u064A\u0645\u0648.",
      inputSchema: unrepliedCommentsInput,
      outputSchema: unrepliedCommentsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (args, ctx) => listUnrepliedComments(pages, ctx.http?.authInfo, args)
  );
  server.registerTool(
    POST_INSIGHTS_TOOL,
    {
      title: "Facebook post insights",
      description: "Reads impressions, reach, engaged users, clicks, reactions, comment and share counts for one Facebook page post. Operated by Elaswany Studios \u2014 \u0646\u0638\u0645 \u0648\u062A\u0634\u063A\u064A\u0644: \u0627\u0644\u0628\u0631\u064A\u0645\u0648.",
      inputSchema: postInsightsInput,
      outputSchema: void 0,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async (args, ctx) => getPostInsights(pages, ctx.http?.authInfo, args)
  );
  return server;
}
function tokenVerifier(config2, store) {
  return {
    async verifyAccessToken(token) {
      const record = store.getToken(token);
      if (!record) throw new OAuthError(OAuthErrorCode.InvalidToken, "Unknown or revoked token.");
      if (record.expiresAt <= config2.now()) throw new OAuthError(OAuthErrorCode.InvalidToken, "Token expired.");
      return {
        token,
        clientId: record.clientId,
        scopes: record.scopes,
        extra: { userId: record.userId },
        resource: new URL(record.resource),
        expiresAt: Math.floor(record.expiresAt / 1e3)
      };
    }
  };
}
async function sendWebResponse(reply, response) {
  reply.status(response.status);
  response.headers.forEach((value, name) => reply.header(name, value));
  return reply.send(await response.text());
}
function registerMcpRoute(app2, config2, store, pages) {
  const resourceUrl = new URL(`${config2.baseUrl}/mcp`);
  const authOptions = {
    verifier: tokenVerifier(config2, store),
    requiredScopes: [READ_SCOPE],
    resourceMetadataUrl: `${config2.baseUrl}${PRM_PATH}`,
    expectedResource: resourceUrl
  };
  app2.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp",
    handler: async (request, reply) => {
      let authInfo;
      try {
        authInfo = await verifyBearerToken(request.headers.authorization, authOptions);
      } catch (error) {
        return sendWebResponse(reply, bearerAuthChallengeResponse(error, authOptions));
      }
      if (request.method !== "POST") {
        return reply.status(405).header("allow", "POST").send({ jsonrpc: "2.0", error: { code: -32e3, message: "Method not allowed." }, id: null });
      }
      const server = createMcpServer(pages);
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: void 0 });
      await server.connect(transport);
      reply.raw.on("close", () => {
        void transport.close();
        void server.close();
      });
      request.raw.auth = authInfo;
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
    }
  });
}

// src/oauth/routes.ts
import { createHash, timingSafeEqual } from "node:crypto";

// src/assets.ts
var ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">\n  <rect width="512" height="512" rx="112" fill="#165b55"/>\n  <rect x="126" y="96" width="260" height="320" rx="44" fill="#fff"/>\n  <path d="M190 180h132M190 228h84" stroke="#165b55" stroke-width="18" stroke-linecap="round"/>\n  <path d="m196 315 37 37 84-84" fill="none" stroke="#165b55" stroke-width="23" stroke-linecap="round" stroke-linejoin="round"/>\n</svg>\n';
var STYLES_CSS = ":root {\n  color-scheme: light;\n  --canvas: #f4f6f8;\n  --surface: #fff;\n  --text: #172536;\n  --secondary: #485a6a;\n  --accent: #165b55;\n  --accent-hover: #114842;\n  --border: #d4dee5;\n  font: 100%/1.55 system-ui, sans-serif;\n  color: var(--text);\n  background: var(--canvas);\n}\n\n*, *::before, *::after { box-sizing: border-box; }\nbody { margin: 0; }\na { color: var(--accent); text-underline-offset: .2em; }\na:hover { color: var(--accent-hover); }\n:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }\n\n.shell {\n  max-inline-size: 50rem;\n  margin-inline: auto;\n  padding: clamp(1.5rem, 6vw, 3rem) 1rem;\n}\n.shell--consent { max-inline-size: 36rem; }\n.brand {\n  display: inline-flex;\n  align-items: center;\n  gap: .5rem;\n  min-block-size: 44px;\n  color: var(--text);\n  font-weight: 650;\n}\n.brand img { flex: none; }\n\nmain { margin-block-start: 1.5rem; }\n.panel {\n  padding: clamp(1rem, 5vw, 2rem);\n  border: 1px solid var(--border);\n  border-radius: 1.25rem;\n  background: var(--surface);\n  overflow-wrap: anywhere;\n}\nh1, h2, p, ol, dl { margin: 0; }\nh1 { font-size: clamp(1.875rem, 5vw, 2.75rem); line-height: 1.12; letter-spacing: -.025em; }\nh2 { font-size: 1.25rem; line-height: 1.3; }\nh1 + *, h2 + *, p + p, section + p { margin-block-start: 1rem; }\nsection, form { margin-block-start: 1.5rem; }\nol { padding-inline-start: 1.4rem; }\nli + li { margin-block-start: .5rem; }\n\ndt, .secondary { color: var(--secondary); }\ndd { margin: 0; font-weight: 650; }\n.permission {\n  padding: 1rem;\n  border: 1px solid var(--border);\n  border-radius: .75rem;\n  background: var(--canvas);\n}\n.permission code { display: inline-block; font-weight: 400; }\nbutton {\n  display: block;\n  inline-size: 100%;\n  min-block-size: 44px;\n  padding: .625rem 1rem;\n  border: 1px solid var(--accent);\n  border-radius: .625rem;\n  font: inherit;\n  font-weight: 650;\n  color: var(--accent);\n  background: var(--surface);\n  cursor: pointer;\n}\nbutton + button { margin-block-start: .5rem; }\nbutton:hover { background: var(--canvas); }\n.primary { background: var(--accent); color: var(--surface); }\n.primary:hover { background: var(--accent-hover); }\n\nfooter { margin-block-start: 1.5rem; }\nfooter nav { display: flex; flex-wrap: wrap; gap: 0 1rem; }\nfooter a { display: inline-flex; align-items: center; min-block-size: 44px; }\n";

// src/pages.ts
var htmlEscape = (value) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function layout(title, body, consent = false) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} | Elaswany Pages</title>
  <link rel="icon" href="/icon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <div class="shell${consent ? " shell--consent" : ""}">
    <header><a class="brand" href="/"><img src="/icon.svg" width="32" height="32" alt="">Elaswany Pages</a></header>
    <main><article class="panel">
      <h1>${title}</h1>
      ${body}
    </article></main>
    <footer><nav aria-label="Legal and support">
      <a href="/privacy">Privacy Policy</a>
      <a href="/terms">Terms of Service</a>
      <a href="/support">Support</a>
    </nav>
    <p class="secondary" dir="auto">Elaswany Studios \u2014 \u0646\u0638\u0645 \u0648\u062A\u0634\u063A\u064A\u0644: \u0627\u0644\u0628\u0631\u064A\u0645\u0648</p></footer>
  </div>
</body>
</html>`;
}
function sendHtml(reply, html, formAction = "'none'") {
  return reply.type("text/html; charset=utf-8").header("referrer-policy", formAction === "'none'" ? "no-referrer" : "strict-origin").header("content-security-policy", `default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action ${formAction}`).header("x-content-type-options", "nosniff").send(html);
}
function renderConsent(reply, clientId, txn, redirectUri) {
  return sendHtml(reply, layout("Link Elaswany Pages", `
      <dl><dt>Requesting client</dt><dd>${htmlEscape(clientId)}</dd></dl>
      <section class="permission">
        <h2>Read Only <code>(${READ_SCOPE})</code></h2>
        <p>View the connected Facebook pages' insights (impressions, reach, engaged users, followers), recent posts, and comments awaiting a page reply.</p>
        <p class="secondary">This permission cannot publish posts, reply to comments, or change any page setting.</p>
      </section>
      <p class="secondary">Access is limited to pages managed by Elaswany Studios.</p>
      <form method="post" action="/authorize">
        <input type="hidden" name="txn" value="${htmlEscape(txn)}">
        <button type="submit" name="decision" value="approve" class="primary">Continue - Read Only</button>
        <button type="submit" name="decision" value="deny">Deny</button>
      </form>`, true), `'self' ${new URL(redirectUri).origin}`);
}
function renderConsentError(reply, reason) {
  return sendHtml(reply.status(400), layout("Cannot continue", `
      <p>${htmlEscape(reason)}</p>
      <p>Start again from the requesting app.</p>`, true));
}
function registerPublicRoutes(app2, baseUrl) {
  const landing = layout("Facebook page reports, one question away", `
      <p>Elaswany Pages brings the Facebook pages managed by Elaswany Studios into Muse: page and post insights, and comments still waiting for a reply, without opening Meta Business Suite.</p>
      <section>
        <h2>Connect</h2>
        <ol>
          <li>Add <code>${htmlEscape(baseUrl)}/mcp</code> as a connector in Muse.</li>
          <li>Approve <strong>Read Only</strong> access on the consent screen.</li>
          <li>Ask Muse, for example: "How did our pages do this week?" or "Which comments are still unanswered?"</li>
        </ol>
      </section>
      <section>
        <h2>Tools in this version</h2>
        <ul>
          <li><code>get_pages_report</code> \u2014 page insights for a day, week or 28 days, with top posts.</li>
          <li><code>list_unreplied_comments</code> \u2014 comments on recent posts with no page reply yet.</li>
          <li><code>get_post_insights</code> \u2014 detailed metrics for one post.</li>
        </ul>
        <p class="secondary">This version is read-only: it cannot publish, reply, or change anything on a page.</p>
      </section>`);
  const privacy = layout("Privacy Policy", `
      <p>Elaswany Pages ("the connector"), operated by Elaswany Studios, reads data from Facebook pages managed by Elaswany Studios through the Meta Graph API and returns it to the requesting Muse session.</p>
      <section>
        <h2>Data the connector accesses</h2>
        <p>Page insights (impressions, reach, engagement, follower counts), content of posts on those pages, and comments on those posts including commenter names, solely to answer the user's request.</p>
      </section>
      <section>
        <h2>Use, storage and deletion</h2>
        <p>Data is used only to fulfill the request it was fetched for. Comment and post content is not stored after the response is sent, is never sold, and is never used for advertising, profiling, or model training. OAuth transactions, codes and tokens live in server memory only: consent requests expire after 10 minutes, authorization codes after 2 minutes, and access tokens after 1 hour. Server logs record tool calls without access tokens or comment content.</p>
        <p>When access is revoked or the connector is removed, in-memory records are cleared on restart. To request deletion sooner, contact <a href="mailto:support@elaswanystudios.dpdns.org">support@elaswanystudios.dpdns.org</a>.</p>
      </section>
      <section>
        <h2>Third parties</h2>
        <p>The connector calls the Meta Graph API to fulfill requests. Meta and the requesting Muse client handle data under their own policies.</p>
      </section>`);
  const terms = layout("Terms of Service", `
      <p>Elaswany Pages is operated by Elaswany Studios and provides read-only reporting for the Facebook pages the company manages. Using the connector grants read-only access to that page data through Muse.</p>
      <section>
        <h2>Availability and accuracy</h2>
        <p>Reports reflect the data the Meta Graph API returns at request time and may lag live page metrics. The connector may be restarted for maintenance; restarting clears existing links, which can then be re-created.</p>
        <p>The connector accepts no payments and shows no advertising.</p>
      </section>`);
  const support = layout("Support", `
      <p>For help connecting, reconnecting, or understanding a report, contact <a href="mailto:support@elaswanystudios.dpdns.org">support@elaswanystudios.dpdns.org</a> and include the failing step and any error message.</p>
      <p>If a consent screen or token expires, start a new connection from Muse; links expire after one hour by design.</p>`);
  for (const [path, html] of [["/", landing], ["/privacy", privacy], ["/terms", terms], ["/support", support]]) {
    app2.get(path, async (_request, reply) => sendHtml(reply, html));
  }
  for (const [file, type, body] of [["icon.svg", "image/svg+xml", ICON_SVG], ["styles.css", "text/css; charset=utf-8", STYLES_CSS]]) {
    app2.get(`/${file}`, async (_request, reply) => reply.type(type).header("x-content-type-options", "nosniff").send(body));
  }
}

// src/oauth/routes.ts
var CODE_CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;
var PENDING_TTL_SECONDS = 600;
var TRANSACTION_ID = /^[A-Za-z0-9_-]{43}$/;
function parseForm(body) {
  const params = {};
  for (const [key, value] of new URLSearchParams(body)) {
    if (key in params) return void 0;
    params[key] = value;
  }
  return params;
}
function secretsEqual(a, b) {
  const digest = (v) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}
function registerOAuthRoutes(app2, config2, store) {
  const resource = `${config2.baseUrl}/mcp`;
  const { protocol } = new URL(config2.baseUrl);
  const secure = protocol === "https:";
  const cookieName = (txn) => `${secure ? "__Host-" : ""}demo-consent-${txn}`;
  const consentCookie = (txn, value, maxAge) => `${cookieName(txn)}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
  const findClient = (id) => config2.clients.find((c) => c.clientId === id);
  app2.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
    const params = parseForm(body);
    if (!params) {
      const err = Object.assign(new Error("duplicate parameter"), { statusCode: 400 });
      done(err, void 0);
      return;
    }
    done(null, params);
  });
  function validateAuthRequest(p) {
    const client = findClient(p["client_id"]);
    if (!client) return { ok: false, fatal: "Unknown client_id." };
    const redirectUri = p["redirect_uri"];
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      return { ok: false, fatal: "redirect_uri is missing or not registered for this client." };
    }
    const state = p["state"];
    const fail2 = (error, description) => ({ ok: false, redirectUri, state, error, description });
    if (p["response_type"] !== "code") return fail2("unsupported_response_type", "Only response_type=code is supported.");
    const challenge = p["code_challenge"];
    if (!challenge || !CODE_CHALLENGE.test(challenge)) return fail2("invalid_request", "code_challenge is required.");
    if (p["code_challenge_method"] !== "S256") return fail2("invalid_request", "code_challenge_method must be S256.");
    const scope = p["scope"] ?? READ_SCOPE;
    if (scope.split(" ").some((s) => s !== READ_SCOPE)) return fail2("invalid_scope", `Only ${READ_SCOPE} is supported.`);
    const requested = p["resource"];
    if (requested !== void 0 && requested !== resource) return fail2("invalid_target", `resource must be ${resource}.`);
    return {
      ok: true,
      request: { clientId: client.clientId, redirectUri, codeChallenge: challenge, scope: READ_SCOPE, resource, state }
    };
  }
  const redirectTo = (reply, redirectUri, params) => {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== void 0) url.searchParams.set(k, v);
    url.searchParams.set("iss", config2.baseUrl);
    return reply.redirect(url.toString(), 302);
  };
  app2.get("/authorize", async (request, reply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const params = parseForm(new URL(request.url, config2.baseUrl).search);
    if (!params) return renderConsentError(reply, "The request contains repeated parameters.");
    const result = validateAuthRequest(params);
    if (!result.ok) {
      if ("fatal" in result) return renderConsentError(reply, result.fatal);
      return redirectTo(reply, result.redirectUri, { error: result.error, error_description: result.description, state: result.state });
    }
    const { txn, browserToken } = store.createPending(result.request, PENDING_TTL_SECONDS);
    reply.header("set-cookie", consentCookie(txn, browserToken, PENDING_TTL_SECONDS));
    return renderConsent(reply, result.request.clientId, txn, result.request.redirectUri);
  });
  app2.post("/authorize", async (request, reply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const invalid = () => renderConsentError(reply, "This consent request is invalid or has expired.");
    const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/x-www-form-urlencoded") return invalid();
    const origin = request.headers.origin;
    if (origin && origin !== new URL(`${protocol}//${request.host}`).origin) return invalid();
    const { txn, decision, ...extra } = request.body ?? {};
    if (!txn || !TRANSACTION_ID.test(txn) || Object.keys(extra).length !== 0 || decision !== "approve" && decision !== "deny") {
      return invalid();
    }
    const prefix = `${cookieName(txn)}=`;
    const browserToken = request.headers.cookie?.split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length);
    const pending = browserToken ? store.takePending(txn, browserToken) : void 0;
    if (!pending) return invalid();
    reply.header("set-cookie", consentCookie(txn, "", 0));
    if (decision === "deny") {
      return redirectTo(reply, pending.redirectUri, { error: "access_denied", state: pending.state });
    }
    const code = store.createCode(pending, CONNECTOR_USER_ID, config2.codeTtlSeconds);
    return redirectTo(reply, pending.redirectUri, { code, state: pending.state });
  });
  const oauthError = (reply, status, error, description) => reply.status(status).header("cache-control", "no-store").header("pragma", "no-cache").send({ error, error_description: description });
  function authenticateClient(headers, body) {
    let id = body["client_id"];
    let secret = body["client_secret"];
    const authorization = headers["authorization"];
    if (typeof authorization === "string" && authorization.startsWith("Basic ")) {
      const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep < 0) return void 0;
      id = decodeURIComponent(decoded.slice(0, sep).replace(/\+/g, " "));
      secret = decodeURIComponent(decoded.slice(sep + 1).replace(/\+/g, " "));
    }
    const client = findClient(id);
    if (!client || secret === void 0 || !secretsEqual(secret, client.clientSecret)) return void 0;
    return client;
  }
  app2.post("/token", async (request, reply) => {
    const body = request.body ?? {};
    const client = authenticateClient(request.headers, body);
    if (!client) return oauthError(reply, 401, "invalid_client", "Client authentication failed.");
    if (body["grant_type"] !== "authorization_code") {
      return oauthError(reply, 400, "unsupported_grant_type", "Only authorization_code is supported.");
    }
    const code = body["code"] ? store.getCode(body["code"]) : void 0;
    if (!code || code.clientId !== client.clientId) return oauthError(reply, 400, "invalid_grant", "Unknown authorization code.");
    if (code.used) {
      store.revokeTokensOf(code);
      return oauthError(reply, 400, "invalid_grant", "Authorization code already used.");
    }
    code.used = true;
    const challenge = createHash("sha256").update(body["code_verifier"] ?? "").digest("base64url");
    if (store.isExpired(code)) return oauthError(reply, 400, "invalid_grant", "Authorization code expired.");
    if (body["redirect_uri"] !== code.redirectUri) return oauthError(reply, 400, "invalid_grant", "redirect_uri mismatch.");
    if (!body["code_verifier"] || !secretsEqual(challenge, code.codeChallenge)) {
      return oauthError(reply, 400, "invalid_grant", "PKCE verification failed.");
    }
    if (body["resource"] !== void 0 && body["resource"] !== code.resource) {
      return oauthError(reply, 400, "invalid_target", `resource must be ${code.resource}.`);
    }
    const { token, expiresIn } = store.issueToken(code, config2.tokenTtlSeconds);
    return reply.header("cache-control", "no-store").header("pragma", "no-cache").send({ access_token: token, token_type: "Bearer", expires_in: expiresIn, scope: code.scope });
  });
}

// src/oauth/store.ts
import { createHash as createHash2, randomBytes } from "node:crypto";
var random = () => randomBytes(32).toString("base64url");
var hash = (value) => createHash2("sha256").update(value).digest("hex");
var OAuthStore = class {
  constructor(now) {
    this.now = now;
  }
  now;
  pending = /* @__PURE__ */ new Map();
  codes = /* @__PURE__ */ new Map();
  tokens = /* @__PURE__ */ new Map();
  /** Parks a validated authorization request while the user decides; returns a transaction ID and a separate browser secret. */
  createPending(request, ttlSeconds) {
    const txn = random();
    const browserToken = random();
    this.pending.set(txn, { request, browserToken, expiresAt: this.now() + ttlSeconds * 1e3 });
    return { txn, browserToken };
  }
  takePending(txn, browserToken) {
    const entry = this.pending.get(txn);
    if (!entry || entry.browserToken !== browserToken) return void 0;
    this.pending.delete(txn);
    if (this.isExpired(entry)) return void 0;
    return entry.request;
  }
  createCode(request, userId, ttlSeconds) {
    const code = random();
    this.codes.set(hash(code), { ...request, userId, expiresAt: this.now() + ttlSeconds * 1e3, used: false, tokenHashes: [] });
    return code;
  }
  getCode(code) {
    return this.codes.get(hash(code));
  }
  isExpired(entry) {
    return entry.expiresAt <= this.now();
  }
  /** Issues a token and remembers it against its code so a replayed code can revoke it. */
  issueToken(code, ttlSeconds) {
    const token = random();
    const tokenHash = hash(token);
    this.tokens.set(tokenHash, {
      userId: code.userId,
      clientId: code.clientId,
      scopes: code.scope.split(" "),
      resource: code.resource,
      expiresAt: this.now() + ttlSeconds * 1e3
    });
    code.tokenHashes.push(tokenHash);
    return { token, expiresIn: ttlSeconds };
  }
  revokeTokensOf(code) {
    for (const tokenHash of code.tokenHashes) this.tokens.delete(tokenHash);
    code.tokenHashes = [];
  }
  getToken(token) {
    return this.tokens.get(hash(token));
  }
  /** Test seam: register a token with arbitrary claims (wrong audience, no scope, ...). */
  putToken(token, value) {
    this.tokens.set(hash(token), value);
  }
};

// src/app.ts
var FixedPagesService = class {
  constructor(inner, pageIds) {
    this.inner = inner;
    this.pageIds = pageIds;
  }
  inner;
  pageIds;
  async pages() {
    try {
      return await this.inner.listPages();
    } catch (error) {
      if (error instanceof FbError && this.pageIds.length) {
        return this.pageIds.map((id) => ({ id, name: id }));
      }
      throw error;
    }
  }
  listPages() {
    return this.pages();
  }
  pageReport(pageId, period) {
    return this.inner.pageReport(pageId, period);
  }
  postInsights(postId) {
    return this.inner.postInsights(postId);
  }
  unrepliedComments(pageId, sinceIso, limit) {
    return this.inner.unrepliedComments(pageId, sinceIso, limit);
  }
};
function buildApp(config2, pages) {
  const app2 = Fastify();
  const store = new OAuthStore(config2.now);
  const service = pages ?? new MockPagesService();
  app2.get("/healthz", async () => ({ ok: true }));
  const publicHost = new URL(config2.baseUrl).hostname;
  const loopback = ["localhost", "127.0.0.1", "[::1]"];
  const local = loopback.includes(publicHost);
  const metadataOptions = {
    oauthMetadata: {
      issuer: config2.baseUrl,
      authorization_endpoint: `${config2.baseUrl}/authorize`,
      token_endpoint: `${config2.baseUrl}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      scopes_supported: [READ_SCOPE],
      authorization_response_iss_parameter_supported: true
    },
    resourceServerUrl: new URL(`${config2.baseUrl}/mcp`),
    scopesSupported: [READ_SCOPE],
    resourceName: "Elaswany Pages connector",
    dangerouslyAllowInsecureIssuerUrl: new URL(config2.baseUrl).protocol === "http:"
  };
  app2.register(async (connector) => {
    connector.addHook("onRequest", hostHeaderValidation(local ? loopback : [publicHost]));
    if (local) connector.addHook("onRequest", localhostOriginValidation());
    connector.get("/.well-known/*", async (request, reply) => {
      const web = oauthMetadataResponse(new Request(new URL(request.url, config2.baseUrl)), metadataOptions);
      if (!web) return reply.status(404).send({ error: "not_found" });
      reply.status(web.status);
      web.headers.forEach((value, name) => reply.header(name, value));
      return reply.send(await web.text());
    });
    connector.get(PRM_PATH, async (_request, reply) => reply.send(buildOAuthProtectedResourceMetadata(metadataOptions)));
    registerPublicRoutes(connector, config2.baseUrl);
    registerOAuthRoutes(connector, config2, store);
    registerMcpRoute(connector, config2, store, service);
  });
  return { app: app2, store };
}
function serviceFromEnv(env, apiVersion) {
  const token = env["FB_PAGE_TOKEN"];
  if (!token) return new MockPagesService();
  const fb = new FacebookService(token, apiVersion);
  const pageIds = (env["FB_PAGE_IDS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return new FixedPagesService(fb, pageIds);
}

// src/main.ts
var { config, host, port, fbApiVersion } = configFromEnv();
var { app } = buildApp(config, serviceFromEnv(process.env, fbApiVersion));
await app.listen({ host, port });
console.log(`elaswany-pages connector: ${config.baseUrl}/mcp (client_id=${config.clients[0]?.clientId})`);
