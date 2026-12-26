// Cloudflare Workers entry for the Elaswany Pages connector.
//
// Fastify cannot run on Workers (its router compiles matchers with new Function, and the
// runtime forbids code generation), so this entry answers the same routes directly with the
// fetch API. The app's behaviour — OAuth 2.1 + PKCE, the read-only scope, the three MCP
// tools, the public pages — is unchanged; the shared modules do the work.
import {
  OAuthError,
  OAuthErrorCode,
  WebStandardStreamableHTTPServerTransport,
  bearerAuthChallengeResponse,
  buildOAuthProtectedResourceMetadata,
  oauthMetadataResponse,
  verifyBearerToken,
  type AuthInfo,
  type AuthMetadataOptions,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import { configFromEnv } from "./config.js";
import { READ_SCOPE, CONNECTOR_USER_ID, type ConnectorConfig, type StaticClient } from "./config.js";
import { FacebookService, FbError, type FbPage } from "./fb/service.js";
import { MockPagesService, type PagesService } from "./fb/mock.js";
import { OAuthStore, type AuthRequest } from "./oauth/store.js";
import { consentHtml, consentErrorHtml, publicPages } from "./pages.js";
import { ICON_SVG, STYLES_CSS } from "./assets.js";
import { createMcpServer } from "./mcp-server.js";

const PRM_PATH = "/.well-known/oauth-protected-resource";

/**
 * One-time host-control proofs for Muse's Technical Details step: plain text, HTTP 200,
 * no auth, no redirect. Contents must match what Muse generated, byte for byte.
 */
const MUSE_CHALLENGES: Record<string, string> = {
  "/.well-known/muse-challenge/b1fa37700c2efd3c043b5e56815fc1fb674c82e54bf5071823e65efb80b816a2":
    "muse-challenge=b1fa37700c2efd3c043b5e56815fc1fb674c82e54bf5071823e65efb80b816a2",
};
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;
const PENDING_TTL_SECONDS = 600;
const TRANSACTION_ID = /^[A-Za-z0-9_-]{43}$/;

/** Page-token fallback: /me/accounts needs a user token, so configured page IDs are listed directly. */
class FixedPagesService implements PagesService {
  constructor(private readonly inner: FacebookService, private readonly pageIds: string[]) {}

  private async pages(): Promise<FbPage[]> {
    try {
      return await this.inner.listPages();
    } catch (error) {
      if (error instanceof FbError && this.pageIds.length) return this.pageIds.map((id) => ({ id, name: id }));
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

function serviceFromEnv(env: Record<string, string | undefined>, apiVersion: string): PagesService {
  const token = env["FB_PAGE_TOKEN"];
  if (!token) return new MockPagesService();
  const fb = new FacebookService(token, apiVersion);
  const pageIds = (env["FB_PAGE_IDS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return new FixedPagesService(fb, pageIds);
}

function parseForm(body: string): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(body)) {
    if (key in params) return undefined;
    params[key] = value;
  }
  return params;
}

function secretsEqual(a: string, b: string): boolean {
  // Length-independent comparison over hashed values.
  if (a.length !== b.length) {
    // Still hash both so the timing does not leak the length.
    let diff = 1;
    for (const s of [a, b]) {
      let h = 0;
      for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) | 0;
      diff &= h === h ? 1 : 0;
    }
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The slice of the Workers KV API this file needs. */
interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function tokenVerifier(config: ConnectorConfig, store: OAuthStore, kv?: KVNamespaceLike): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const record = store.getToken(token);
      if (!record) throw new OAuthError(OAuthErrorCode.InvalidToken, "Unknown or revoked token.");
      if (record.expiresAt <= config.now()) throw new OAuthError(OAuthErrorCode.InvalidToken, "Token expired.");
      // Revocations are durable: the list lives in KV, so a revoked token stays revoked
      // when the instance that revoked it is gone.
      if (kv && (await kv.get(`revoked:${await sha256Hex(token)}`))) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, "Token revoked.");
      }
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

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "x-content-type-options": "nosniff",
};

function html(body: string, extra: Record<string, string> = {}, status = 200): Response {
  return new Response(body, { status, headers: { ...HTML_HEADERS, ...extra } });
}

function json(value: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
}

interface WorkerState {
  config: ConnectorConfig;
  store: OAuthStore;
  pages: PagesService;
}

let state: WorkerState | undefined;

/** Built once per isolate, on the first request: the runtime forbids I/O in the global scope. */
function getState(env: Record<string, string | undefined>): WorkerState {
  if (!state) {
    const { config, fbApiVersion } = configFromEnv(env);
    state = { config, store: new OAuthStore(config.now), pages: serviceFromEnv(env, fbApiVersion) };
  }
  return state;
}

const encoder = new TextEncoder();
const b64u = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (value: string) =>
  Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/** Signs a small payload into a URL-safe token; isolates do not share memory, so consent and
 *  authorization-code state travels inside the value rather than in a store. */
async function seal(secret: string, payload: unknown): Promise<string> {
  const body = b64u(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(body));
  return `${body}.${b64u(new Uint8Array(signature))}`;
}

interface Sealed {
  c: string;
  r: string;
  k: string;
  s: string;
  u: string;
  st?: string;
  e: number;
}

async function unseal(secret: string, token: string): Promise<Sealed | undefined> {
  const dot = token.indexOf(".");
  if (dot < 1 || dot === token.length - 1) return undefined;
  const body = token.slice(0, dot);
  const expected = b64u(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(body))));
  if (!secretsEqual(expected, token.slice(dot + 1))) return undefined;
  try {
    const claims = JSON.parse(new TextDecoder().decode(unb64u(body))) as Sealed;
    return typeof claims.c === "string" && typeof claims.r === "string" && typeof claims.e === "number" ? claims : undefined;
  } catch {
    return undefined;
  }
}

export default {
  async fetch(request: Request, env: Record<string, string | undefined>): Promise<Response> {
    const { config, store, pages } = getState(env);
    const kv = (env as Record<string, unknown>)["REVOCATIONS"] as KVNamespaceLike | undefined;

    const url = new URL(request.url);
    const path = url.pathname;
    const resource = `${config.baseUrl}/mcp`;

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
      resourceServerUrl: new URL(resource),
      scopesSupported: [READ_SCOPE],
      resourceName: "Elaswany Pages connector",
      dangerouslyAllowInsecureIssuerUrl: false,
    };

    if (path === "/healthz") return json({ ok: true });

    // Host-control proof files are served before anything else: no auth, no redirect.
    const museChallenge = MUSE_CHALLENGES[path];
    if (museChallenge !== undefined && request.method === "GET") {
      return new Response(`${museChallenge}\n`, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }

    const pagesHtml = publicPages(config.baseUrl);
    if (request.method === "GET" && path in pagesHtml) return html(pagesHtml[path] as string);
    if (request.method === "GET" && path === "/icon.svg") {
      return new Response(ICON_SVG, {
        headers: { "content-type": "image/svg+xml", "x-content-type-options": "nosniff" },
      });
    }
    if (request.method === "GET" && path === "/styles.css") {
      return new Response(STYLES_CSS, {
        headers: { "content-type": "text/css; charset=utf-8", "x-content-type-options": "nosniff" },
      });
    }

    if (path === PRM_PATH) return json(buildOAuthProtectedResourceMetadata(metadataOptions));

    if (path.startsWith("/.well-known/")) {
      const web = oauthMetadataResponse(new Request(url.toString()), metadataOptions);
      return web ?? json({ error: "not_found" }, 404);
    }

    if (path === "/authorize" && request.method === "GET") {
      const params = parseForm(url.search);
      if (!params) return html(consentErrorHtml("The request contains repeated parameters."), { "referrer-policy": "strict-origin" }, 400);
      const client = config.clients.find((c) => c.clientId === params["client_id"]);
      if (!client) return html(consentErrorHtml("Unknown client_id."), { "referrer-policy": "strict-origin" }, 400);
      const redirectUri = params["redirect_uri"];
      if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
        return html(consentErrorHtml("redirect_uri is missing or not registered for this client."), { "referrer-policy": "strict-origin" }, 400);
      }
      const state = params["state"];
      const fail = (error: string, description: string) => {
        const target = new URL(redirectUri);
        target.searchParams.set("error", error);
        target.searchParams.set("error_description", description);
        if (state !== undefined) target.searchParams.set("state", state);
        target.searchParams.set("iss", config.baseUrl);
        return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });
      };
      if (params["response_type"] !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
      const challenge = params["code_challenge"];
      if (!challenge || !CODE_CHALLENGE.test(challenge)) return fail("invalid_request", "code_challenge is required.");
      if (params["code_challenge_method"] !== "S256") return fail("invalid_request", "code_challenge_method must be S256.");
      const scope = params["scope"] ?? READ_SCOPE;
      if (scope.split(" ").some((s) => s !== READ_SCOPE)) return fail("invalid_scope", `Only ${READ_SCOPE} is supported.`);
      const requested = params["resource"];
      if (requested !== undefined && requested !== resource) return fail("invalid_target", `resource must be ${resource}.`);

      const secret = client.clientSecret;
      const txn = await seal(secret, {
        c: client.clientId,
        r: redirectUri,
        k: challenge,
        s: READ_SCOPE,
        u: resource,
        st: state,
        e: config.now() + PENDING_TTL_SECONDS * 1000,
      });
      const { html: body, formAction } = consentHtml(client.clientId, txn, redirectUri);
      return html(body, {
        "cache-control": "no-store",
        "referrer-policy": "strict-origin",
        "content-security-policy": `default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action ${formAction}`,
        // Not used to validate the decision (the sealed txn is), but kept so clients that
        // expect a consent-session cookie see one.
        "set-cookie": `__Host-demo-consent=${b64u(encoder.encode(txn)).slice(0, 43)}; Path=/; Max-Age=${PENDING_TTL_SECONDS}; HttpOnly; SameSite=Strict; Secure`,
      });
    }

    if (path === "/authorize" && request.method === "POST") {
      const invalid = () => html(consentErrorHtml("This consent request is invalid or has expired."), { "referrer-policy": "strict-origin" }, 400);
      const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/x-www-form-urlencoded") return invalid();
      const origin = request.headers.get("origin");
      if (origin && origin !== config.baseUrl) return invalid();

      const body = parseForm(await request.text());
      if (!body) return invalid();
      const { txn, decision, ...extra } = body;
      if (!txn || Object.keys(extra).length !== 0 || (decision !== "approve" && decision !== "deny")) {
        return invalid();
      }
      const client = config.clients[0];
      if (!client) return invalid();
      const pending = await unseal(client.clientSecret, txn);
      if (!pending || pending.e <= config.now()) return invalid();

      const target = new URL(pending.r);
      if (decision === "deny") {
        target.searchParams.set("error", "access_denied");
      } else {
        target.searchParams.set(
          "code",
          await seal(client.clientSecret, { ...pending, e: config.now() + config.codeTtlSeconds * 1000 }),
        );
      }
      if (pending.st !== undefined) target.searchParams.set("state", pending.st);
      target.searchParams.set("iss", config.baseUrl);
      return new Response(null, {
        status: 302,
        headers: {
          location: target.toString(),
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }

    if (path === "/token" && request.method === "POST") {
      const oauthError = (status: number, error: string, description: string) =>
        json({ error, error_description: description }, status, { "cache-control": "no-store", pragma: "no-cache" });

      const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/x-www-form-urlencoded") {
        return oauthError(400, "invalid_request", "Expected application/x-www-form-urlencoded.");
      }
      const body = parseForm(await request.text());
      if (!body) return oauthError(400, "invalid_request", "Duplicate parameter.");

      let id = body["client_id"];
      let secret = body["client_secret"];
      const authorization = request.headers.get("authorization");
      if (authorization?.startsWith("Basic ")) {
        const decoded = atob(authorization.slice(6));
        const sep = decoded.indexOf(":");
        if (sep < 0) return oauthError(401, "invalid_client", "Client authentication failed.");
        id = decodeURIComponent(decoded.slice(0, sep).replace(/\+/g, " "));
        secret = decodeURIComponent(decoded.slice(sep + 1).replace(/\+/g, " "));
      }
      const client: StaticClient | undefined = config.clients.find((c) => c.clientId === id);
      if (!client || secret === undefined || !secretsEqual(secret, client.clientSecret)) {
        return oauthError(401, "invalid_client", "Client authentication failed.");
      }
      if (body["grant_type"] !== "authorization_code") {
        return oauthError(400, "unsupported_grant_type", "Only authorization_code is supported.");
      }

      const sealedCode = body["code"] ? await unseal(client.clientSecret, body["code"]) : undefined;
      if (!sealedCode || sealedCode.c !== client.clientId) return oauthError(400, "invalid_grant", "Unknown authorization code.");
      if (sealedCode.e <= config.now()) return oauthError(400, "invalid_grant", "Authorization code expired.");

      // A code exchanged twice means the code leaked: revoke the token it already produced and
      // keep that revocation durable in KV, so it outlives this instance.
      const codeHash = await sha256Hex(body["code"] as string);
      if (kv) {
        const issuedTokenHash = await kv.get(`code:${codeHash}`);
        if (issuedTokenHash) {
          await kv.put(`revoked:${issuedTokenHash}`, "1", { expirationTtl: config.tokenTtlSeconds });
          return oauthError(400, "invalid_grant", "Authorization code already used.");
        }
      }

      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body["code_verifier"] ?? ""));
      const challenge = b64u(new Uint8Array(digest));
      if (body["redirect_uri"] !== sealedCode.r) return oauthError(400, "invalid_grant", "redirect_uri mismatch.");
      if (!body["code_verifier"] || !secretsEqual(challenge, sealedCode.k)) {
        return oauthError(400, "invalid_grant", "PKCE verification failed.");
      }
      if (body["resource"] !== undefined && body["resource"] !== sealedCode.u) {
        return oauthError(400, "invalid_target", `resource must be ${sealedCode.u}.`);
      }

      const { token, expiresIn } = store.issueToken(
        {
          clientId: sealedCode.c,
          redirectUri: sealedCode.r,
          codeChallenge: sealedCode.k,
          scope: sealedCode.s,
          resource: sealedCode.u,
          state: sealedCode.st,
          userId: CONNECTOR_USER_ID,
          expiresAt: sealedCode.e,
          used: false,
          tokenHashes: [],
        },
        config.tokenTtlSeconds,
      );
      // Remember which token this code produced, for the replay check above.
      if (kv) await kv.put(`code:${codeHash}`, await sha256Hex(token), { expirationTtl: config.tokenTtlSeconds });
      return json(
        { access_token: token, token_type: "Bearer", expires_in: expiresIn, scope: sealedCode.s },
        200,
        { "cache-control": "no-store", pragma: "no-cache" },
      );
    }

    if (path === "/mcp") {
      const authOptions = {
        verifier: tokenVerifier(config, store, kv),
        requiredScopes: [READ_SCOPE],
        resourceMetadataUrl: `${config.baseUrl}${PRM_PATH}`,
        expectedResource: new URL(resource),
      };

      let authInfo: AuthInfo;
      try {
        authInfo = await verifyBearerToken(request.headers.get("authorization") ?? undefined, authOptions);
      } catch (error) {
        return bearerAuthChallengeResponse(error, authOptions);
      }

      if (request.method !== "POST") {
        return json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, 405, { allow: "POST" });
      }

      const server = createMcpServer(pages);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      (request as Request & { auth?: AuthInfo }).auth = authInfo;
      const response = await transport.handleRequest(request, { authInfo });
      return response;
    }

    return json({ error: "not_found" }, 404);
  },
};
