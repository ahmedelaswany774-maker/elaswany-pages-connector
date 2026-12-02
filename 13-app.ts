import Fastify, { type FastifyInstance } from "fastify";
import { hostHeaderValidation, localhostOriginValidation } from "@modelcontextprotocol/fastify";
import { buildOAuthProtectedResourceMetadata, oauthMetadataResponse, type AuthMetadataOptions } from "@modelcontextprotocol/server";
import { READ_SCOPE, type ConnectorConfig } from "./config.js";
import { FacebookService, FbError, type FbPage } from "./fb/service.js";
import { MockPagesService, type PagesService } from "./fb/mock.js";
import { PRM_PATH, registerMcpRoute } from "./mcp.js";
import { registerOAuthRoutes } from "./oauth/routes.js";
import { OAuthStore } from "./oauth/store.js";
import { registerPublicRoutes } from "./pages.js";

export interface ConnectorApp {
  app: FastifyInstance;
  store: OAuthStore;
}

/** Page-token fallback: /me/accounts needs a user token, so configured page IDs are listed directly. */
class FixedPagesService implements PagesService {
  constructor(private readonly inner: FacebookService, private readonly pageIds: string[]) {}

  private async pages(): Promise<FbPage[]> {
    try {
      return await this.inner.listPages();
    } catch (error) {
      if (error instanceof FbError && this.pageIds.length) {
        return this.pageIds.map((id) => ({ id, name: id }));
      }
      throw error;
    }
  }

  listPages(): Promise<FbPage[]> {
    return this.pages();
  }

  pageReport(pageId: string, period: "day" | "week" | "days_28") {
    return this.inner.pageReport(pageId, period);
  }

  postInsights(postId: string) {
    return this.inner.postInsights(postId);
  }

  unrepliedComments(pageId: string, sinceIso: string, limit: number) {
    return this.inner.unrepliedComments(pageId, sinceIso, limit);
  }
}

export function buildApp(config: ConnectorConfig, pages?: PagesService): ConnectorApp {
  const app = Fastify();
  const store = new OAuthStore(config.now);
  const service = pages ?? new MockPagesService();

  app.get("/healthz", async () => ({ ok: true }));

  const publicHost = new URL(config.baseUrl).hostname;
  const loopback = ["localhost", "127.0.0.1", "[::1]"];
  const local = loopback.includes(publicHost);

  const metadataOptions: AuthMetadataOptions = {
    oauthMetadata: {
      issuer: config.baseUrl,
      authorization_endpoint: `${config.baseUrl}/authorize`,
      token_endpoint: `${config.baseUrl}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      scopes_supported: [READ_SCOPE],
      authorization_response_iss_parameter_supported: true,
    },
    resourceServerUrl: new URL(`${config.baseUrl}/mcp`),
    scopesSupported: [READ_SCOPE],
    resourceName: "Elaswany Pages connector",
    dangerouslyAllowInsecureIssuerUrl: new URL(config.baseUrl).protocol === "http:",
  };

  app.register(async (connector) => {
    connector.addHook("onRequest", hostHeaderValidation(local ? loopback : [publicHost]));
    if (local) connector.addHook("onRequest", localhostOriginValidation());

    connector.get("/.well-known/*", async (request, reply) => {
      const web = oauthMetadataResponse(new Request(new URL(request.url, config.baseUrl)), metadataOptions);
      if (!web) return reply.status(404).send({ error: "not_found" });
      reply.status(web.status);
      web.headers.forEach((value, name) => reply.header(name, value));
      return reply.send(await web.text());
    });
    connector.get(PRM_PATH, async (_request, reply) => reply.send(buildOAuthProtectedResourceMetadata(metadataOptions)));

    registerPublicRoutes(connector, config.baseUrl);
    registerOAuthRoutes(connector, config, store);
    registerMcpRoute(connector, config, store, service);
  });
  return { app, store };
}

export function serviceFromEnv(env: NodeJS.ProcessEnv, apiVersion: string): PagesService {
  const token = env["FB_PAGE_TOKEN"];
  if (!token) return new MockPagesService();
  const fb = new FacebookService(token, apiVersion);
  const pageIds = (env["FB_PAGE_IDS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return new FixedPagesService(fb, pageIds);
}
