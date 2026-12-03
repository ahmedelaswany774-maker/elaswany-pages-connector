import type { FastifyInstance, FastifyReply } from "fastify";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import {
  fromJsonSchema,
  McpServer,
  OAuthError,
  OAuthErrorCode,
  bearerAuthChallengeResponse,
  verifyBearerToken,
  type AuthInfo,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import { READ_SCOPE, type ConnectorConfig } from "./config.js";
import type { OAuthStore } from "./oauth/store.js";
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

export const PRM_PATH = "/.well-known/oauth-protected-resource";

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

function tokenVerifier(config: ConnectorConfig, store: OAuthStore): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const record = store.getToken(token);
      if (!record) throw new OAuthError(OAuthErrorCode.InvalidToken, "Unknown or revoked token.");
      if (record.expiresAt <= config.now()) throw new OAuthError(OAuthErrorCode.InvalidToken, "Token expired.");
      return {
        token,
        clientId: record.clientId,
        scopes: record.scopes,
        extra: { userId: record.userId },
        resource: new URL(record.resource),
        expiresAt: Math.floor(record.expiresAt / 1000),
      };
    },
  };
}

async function sendWebResponse(reply: FastifyReply, response: Response): Promise<FastifyReply> {
  reply.status(response.status);
  response.headers.forEach((value, name) => reply.header(name, value));
  return reply.send(await response.text());
}

export function registerMcpRoute(app: FastifyInstance, config: ConnectorConfig, store: OAuthStore, pages: PagesService): void {
  const resourceUrl = new URL(`${config.baseUrl}/mcp`);
  const authOptions = {
    verifier: tokenVerifier(config, store),
    requiredScopes: [READ_SCOPE],
    resourceMetadataUrl: `${config.baseUrl}${PRM_PATH}`,
    expectedResource: resourceUrl,
  };

  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp",
    handler: async (request, reply) => {
      let authInfo: AuthInfo;
      try {
        authInfo = await verifyBearerToken(request.headers.authorization, authOptions);
      } catch (error) {
        return sendWebResponse(reply, bearerAuthChallengeResponse(error, authOptions));
      }

      if (request.method !== "POST") {
        return reply
          .status(405)
          .header("allow", "POST")
          .send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
      }

      const server = createMcpServer(pages);
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      reply.raw.on("close", () => {
        void transport.close();
        void server.close();
      });

      (request.raw as typeof request.raw & { auth?: AuthInfo }).auth = authInfo;
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
    },
  });
}
