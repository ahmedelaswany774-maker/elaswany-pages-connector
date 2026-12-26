import type { FastifyInstance, FastifyReply } from "fastify";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import {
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
import { createMcpServer } from "./mcp-server.js";

export const PRM_PATH = "/.well-known/oauth-protected-resource";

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
      // JSON responses instead of an SSE stream: keeps POST replies self-contained, which
      // matters when the app runs on a serverless host that cannot hold a stream open.
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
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
