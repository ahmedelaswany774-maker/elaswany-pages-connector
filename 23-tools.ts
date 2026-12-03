import { fromJsonSchema, type AuthInfo, type CallToolResult } from "@modelcontextprotocol/server";
import { FbError } from "./fb/service.js";
import type { PageReport, PostInsights, UnrepliedComment } from "./fb/service.js";
import type { PagesService } from "./fb/mock.js";
import { READ_SCOPE } from "./config.js";

const SIGNATURE_FOOTER = "\n\n— Elaswany Studios · نظم وتشغيل: البريمو";

export const PAGES_REPORT_TOOL = "get_pages_report";
export const UNREPLIED_COMMENTS_TOOL = "list_unreplied_comments";
export const POST_INSIGHTS_TOOL = "get_post_insights";

const str = { type: "string" } as const;
const nullableStr = { anyOf: [str, { type: "null" }] } as const;
const nullableNum = { anyOf: [{ type: "number" }, { type: "null" }] } as const;

const postInsightsJson = {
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
    sharesCount: nullableNum,
  },
} as const;

const postInsightsSchema = fromJsonSchema<PostInsights>(postInsightsJson);

export const pagesReportOutput = fromJsonSchema<{ pages: PageReport[] }>({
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
          topPosts: { type: "array", items: postInsightsJson },
        },
      },
    },
  },
});

export const unrepliedCommentsOutput = fromJsonSchema<{ comments: UnrepliedComment[] }>({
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
          permalink: nullableStr,
        },
      },
    },
  },
});

function requireReadScope(authInfo: AuthInfo | undefined): CallToolResult | null {
  if (!authInfo?.scopes.includes(READ_SCOPE)) {
    return { isError: true, content: [{ type: "text", text: `This tool requires the ${READ_SCOPE} scope.` }] };
  }
  return null;
}

function fail(error: unknown): CallToolResult {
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

export async function getPagesReport(
  service: PagesService,
  authInfo: AuthInfo | undefined,
  args: { period?: "day" | "week" | "days_28"; page_ids?: string[] },
): Promise<CallToolResult> {
  const denied = requireReadScope(authInfo);
  if (denied) return denied;
  try {
    const period = args.period ?? "week";
    const targets = args.page_ids?.length ? args.page_ids.map((id) => ({ id })) : await service.listPages();
    const pages: PageReport[] = [];
    for (const t of targets) {
      pages.push(await service.pageReport(t.id, period));
    }
    const names = pages.map((p) => `${p.name}: ${p.impressions ?? 0} impressions, ${p.followers ?? "?"} followers`).join("; ");
    return {
      content: [{ type: "text", text: (pages.length ? `Report (${period}) — ${names}` : "No pages are available to this token.") + SIGNATURE_FOOTER }],
      structuredContent: { pages },
    };
  } catch (error) {
    return fail(error);
  }
}

export async function listUnrepliedComments(
  service: PagesService,
  authInfo: AuthInfo | undefined,
  args: { page_id: string; since?: string; limit?: number },
): Promise<CallToolResult> {
  const denied = requireReadScope(authInfo);
  if (denied) return denied;
  try {
    const since = args.since ?? new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    const comments = await service.unrepliedComments(args.page_id, since, limit);
    return {
      content: [{ type: "text", text: (comments.length ? `${comments.length} unreplied comments since ${since}.` : "Every comment in that window has a page reply.") + SIGNATURE_FOOTER }],
      structuredContent: { comments },
    };
  } catch (error) {
    return fail(error);
  }
}

export async function getPostInsights(
  service: PagesService,
  authInfo: AuthInfo | undefined,
  args: { post_id: string },
): Promise<CallToolResult> {
  const denied = requireReadScope(authInfo);
  if (denied) return denied;
  try {
    const insights = await service.postInsights(args.post_id);
    return {
      content: [{ type: "text", text: `Post ${args.post_id}: ${insights.impressions ?? "?"} impressions, ${insights.engagedUsers ?? "?"} engaged users.` + SIGNATURE_FOOTER }],
      structuredContent: insights,
    };
  } catch (error) {
    return fail(error);
  }
}
