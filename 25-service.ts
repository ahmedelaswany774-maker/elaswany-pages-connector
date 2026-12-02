/** Facebook Graph API client for Elaswany Pages. Read-only in v1. */

export interface FbPage {
  id: string;
  name: string;
  followers?: number;
}

export interface PageReport {
  pageId: string;
  name: string;
  followers: number | null;
  period: string;
  impressions: number | null;
  reach: number | null;
  engagedUsers: number | null;
  topPosts: PostInsights[];
}

export interface PostInsights {
  postId: string;
  createdTime: string | null;
  messageExcerpt: string | null;
  impressions: number | null;
  reach: number | null;
  engagedUsers: number | null;
  clicks: number | null;
  reactions: Record<string, number> | null;
  commentsCount: number | null;
  sharesCount: number | null;
}

export interface UnrepliedComment {
  commentId: string;
  postId: string;
  postExcerpt: string | null;
  commenterName: string | null;
  message: string | null;
  createdTime: string;
  permalink: string | null;
}

export class FbError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly rateLimited: boolean,
    readonly authFailed: boolean,
  ) {
    super(message);
  }
}

const GRAPH_RATE_CODES = new Set([4, 17, 32, 613, 80004]);
const GRAPH_AUTH_CODES = new Set([190, 102, 104]);

type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export class FacebookService {
  constructor(
    private readonly token: string,
    private readonly apiVersion: string = "v21.0",
    private readonly fetchImpl: FetchLike = (url) => fetch(url) as any,
  ) {}

  private url(path: string, params: Record<string, string>): string {
    const u = new URL(`https://graph.facebook.com/${this.apiVersion}/${path.replace(/^\//, "")}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    u.searchParams.set("access_token", this.token);
    return u.toString();
  }

  private async get(path: string, params: Record<string, string> = {}): Promise<any> {
    const resp = await this.fetchImpl(this.url(path, params));
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || body?.error) {
      const err = body?.error ?? {};
      const code = typeof err.code === "number" ? err.code : null;
      throw new FbError(
        err.message ?? `Graph API error (HTTP ${resp.status})`,
        code,
        code !== null && GRAPH_RATE_CODES.has(code),
        (code !== null && GRAPH_AUTH_CODES.has(code)) || resp.status === 401 || resp.status === 403,
      );
    }
    return body;
  }

  /** Pages visible to the configured token. Page token + FB_PAGE_IDS fallback is handled by the factory. */
  async listPages(): Promise<FbPage[]> {
    const data = await this.get("me/accounts", { fields: "id,name,followers_count", limit: "100" });
    return (data.data ?? []).map((p: any) => ({ id: p.id, name: p.name, followers: p.followers_count ?? null }));
  }

  private insightValues(data: any): Record<string, number | null> {
    const out: Record<string, number | null> = {};
    for (const item of data?.data ?? []) {
      const value = item?.values?.[0]?.value;
      out[item.name] = typeof value === "number" ? value : null;
    }
    return out;
  }

  private async safeInsights(id: string, metrics: string[], period?: string): Promise<Record<string, number | null>> {
    const params: Record<string, string> = { metric: metrics.join(",") };
    if (period) params.period = period;
    try {
      return this.insightValues(await this.get(`${id}/insights`, params));
    } catch (error) {
      // Metric availability changes across Graph versions: retry with the core set only.
      if (error instanceof FbError && metrics.length > 1) {
        return this.safeInsights(id, metrics.slice(0, 1), period);
      }
      throw error;
    }
  }

  async postInsights(postId: string): Promise<PostInsights> {
    const post = await this.get(postId, { fields: "message,created_time,shares" });
    const metrics = await this.safeInsights(postId, [
      "post_impressions",
      "post_impressions_unique",
      "post_engaged_users",
      "post_clicks",
      "post_reactions_by_type_total",
    ]);
    let commentsCount: number | null = null;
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
      reactions: reactionsRaw && typeof reactionsRaw === "object" ? (reactionsRaw as Record<string, number>) : null,
      commentsCount,
      sharesCount: post.shares?.count ?? null,
    };
  }

  async pageReport(pageId: string, period: "day" | "week" | "days_28"): Promise<PageReport> {
    const page = await this.get(pageId, { fields: "name,followers_count" });
    const metrics = await this.safeInsights(pageId, ["page_impressions", "page_impressions_unique", "page_engaged_users"], period);
    const posts = await this.get(`${pageId}/posts`, { fields: "id,message,created_time", limit: "5" });
    const topPosts: PostInsights[] = [];
    for (const p of posts.data ?? []) {
      try {
        topPosts.push(await this.postInsights(p.id));
      } catch {
        // A post without insights (too new, deleted) is skipped, not fatal.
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
      topPosts,
    };
  }

  async unrepliedComments(pageId: string, sinceIso: string, limit: number): Promise<UnrepliedComment[]> {
    const sinceSec = Math.floor(new Date(sinceIso).getTime() / 1000);
    const posts = await this.get(`${pageId}/posts`, {
      fields: "id,message,created_time",
      since: String(sinceSec),
      limit: "50",
    });
    const out: UnrepliedComment[] = [];
    for (const post of posts.data ?? []) {
      if (out.length >= limit) break;
      const comments = await this.get(`${post.id}/comments`, {
        fields: "id,from,message,created_time,permalink_url,comments{from,id}",
        limit: "100",
      });
      for (const c of comments.data ?? []) {
        if (out.length >= limit) break;
        if (c.from?.id === pageId) continue; // the page's own comment
        const replies = c.comments?.data ?? [];
        const pageReplied = replies.some((r: any) => r.from?.id === pageId);
        if (pageReplied) continue;
        out.push({
          commentId: c.id,
          postId: post.id,
          postExcerpt: typeof post.message === "string" ? post.message.slice(0, 120) : null,
          commenterName: c.from?.name ?? null,
          message: typeof c.message === "string" ? c.message : null,
          createdTime: c.created_time,
          permalink: c.permalink_url ?? null,
        });
      }
    }
    return out;
  }
}
