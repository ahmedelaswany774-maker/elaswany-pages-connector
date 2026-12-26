// The MCP server definition, independent of the HTTP layer: the Fastify route in mcp.ts
// and the Cloudflare Workers entry both build the server from here.
import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import type { PagesService } from "./fb/mock.js";
import {
  PAGES_REPORT_TOOL,
  UNREPLIED_COMMENTS_TOOL,
  POST_INSIGHTS_TOOL,
  pagesReportOutput,
  unrepliedCommentsOutput,
  getPagesReport,
  listUnrepliedComments,
  getPostInsights,
} from "./tools.js";

const pagesReportInput = fromJsonSchema<{ period?: "day" | "week" | "days_28"; page_ids?: string[] }>({
  type: "object",
  additionalProperties: false,
  properties: {
    period: { enum: ["day", "week", "days_28"] },
    page_ids: { type: "array", items: { type: "string" } },
  },
});

const unrepliedCommentsInput = fromJsonSchema<{ page_id: string; since?: string; limit?: number }>({
  type: "object",
  additionalProperties: false,
  required: ["page_id"],
  properties: {
    page_id: { type: "string" },
    since: { type: "string", format: "date-time" },
    limit: { type: "integer", minimum: 1, maximum: 200 },
  },
});

const postInsightsInput = fromJsonSchema<{ post_id: string }>({
  type: "object",
  additionalProperties: false,
  required: ["post_id"],
  properties: { post_id: { type: "string" } },
});

export function createMcpServer(pages: PagesService): McpServer {
  const server = new McpServer({ name: "elaswany-pages", version: "1.0.0" });

  server.registerTool(
    PAGES_REPORT_TOOL,
    {
      title: "Facebook pages report",
      description:
        "Reads impressions, reach, engaged users and follower counts for the connected Facebook pages over a day, week or 28 days, with the top five posts per page. Operated by Elaswany Studios — نظم وتشغيل: البريمو.",
      inputSchema: pagesReportInput,
      outputSchema: pagesReportOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => getPagesReport(pages, ctx.http?.authInfo, args),
  );

  server.registerTool(
    UNREPLIED_COMMENTS_TOOL,
    {
      title: "Unreplied page comments",
      description:
        "Lists comments on a Facebook page's recent posts that the page has not replied to, with commenter name, text, time and permalink. Operated by Elaswany Studios — نظم وتشغيل: البريمو.",
      inputSchema: unrepliedCommentsInput,
      outputSchema: unrepliedCommentsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => listUnrepliedComments(pages, ctx.http?.authInfo, args),
  );

  server.registerTool(
    POST_INSIGHTS_TOOL,
    {
      title: "Facebook post insights",
      description:
        "Reads impressions, reach, engaged users, clicks, reactions, comment and share counts for one Facebook page post. Operated by Elaswany Studios — نظم وتشغيل: البريمو.",
      inputSchema: postInsightsInput,
      outputSchema: undefined,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => getPostInsights(pages, ctx.http?.authInfo, args),
  );

  return server;
}
