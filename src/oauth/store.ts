import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface AuthRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  state: string | undefined;
}

interface Pending {
  browserToken: string;
  request: AuthRequest;
  expiresAt: number;
}

export interface AuthCode extends AuthRequest {
  userId: string;
  expiresAt: number;
  used: boolean;
  tokenHashes: string[];
}

export interface AccessToken {
  userId: string;
  clientId: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
}

const random = () => randomBytes(32).toString("base64url");
// Tokens are stored by hash so a memory dump or debug print never exposes a usable credential.
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * Access tokens are self-verifying: the claims travel inside the token and are signed, so a
 * token keeps working after the process restarts (serverless instances recycle). Known tokens
 * are still tracked in memory for revocation and replay handling.
 */
// Resolved on first use, not at module load: some runtimes (Cloudflare Workers) forbid
// generating random values in the global scope.
let cachedTokenSecret: string | undefined;
const tokenSecret = () =>
  (cachedTokenSecret ??=
    process.env["CONNECTOR_TOKEN_SECRET"] ?? process.env["CONNECTOR_CLIENT_SECRET"] ?? randomBytes(32).toString("base64url"));

const sign = (payload: string) => createHmac("sha256", tokenSecret()).update(payload).digest("base64url");

function signatureMatches(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** In-memory OAuth state. Demo-grade: lost on restart, no eviction of expired entries beyond lookup. */
export class OAuthStore {
  private pending = new Map<string, Pending>();
  private codes = new Map<string, AuthCode>();
  private tokens = new Map<string, AccessToken>();
  private revoked = new Set<string>();

  constructor(private now: () => number) {}

  /** Parks a validated authorization request while the user decides; returns a transaction ID and a separate browser secret. */
  createPending(request: AuthRequest, ttlSeconds: number): { txn: string; browserToken: string } {
    const txn = random();
    const browserToken = random();
    this.pending.set(txn, { request, browserToken, expiresAt: this.now() + ttlSeconds * 1000 });
    return { txn, browserToken };
  }

  takePending(txn: string, browserToken: string): AuthRequest | undefined {
    const entry = this.pending.get(txn);
    if (!entry || entry.browserToken !== browserToken) return undefined;
    this.pending.delete(txn);
    if (this.isExpired(entry)) return undefined;
    return entry.request;
  }

  createCode(request: AuthRequest, userId: string, ttlSeconds: number): string {
    const code = random();
    this.codes.set(hash(code), { ...request, userId, expiresAt: this.now() + ttlSeconds * 1000, used: false, tokenHashes: [] });
    return code;
  }

  getCode(code: string): AuthCode | undefined {
    return this.codes.get(hash(code));
  }

  isExpired(entry: { expiresAt: number }): boolean {
    return entry.expiresAt <= this.now();
  }

  /** Issues a signed token and remembers it against its code so a replayed code can revoke it. */
  issueToken(code: AuthCode, ttlSeconds: number): { token: string; expiresIn: number } {
    const expiresAt = this.now() + ttlSeconds * 1000;
    const claims = { u: code.userId, c: code.clientId, s: code.scope, r: code.resource, e: expiresAt };
    const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    const token = `${payload}.${sign(payload)}`;
    const tokenHash = hash(token);
    this.tokens.set(tokenHash, {
      userId: code.userId,
      clientId: code.clientId,
      scopes: code.scope.split(" "),
      resource: code.resource,
      expiresAt,
    });
    code.tokenHashes.push(tokenHash);
    return { token, expiresIn: ttlSeconds };
  }

  revokeTokensOf(code: AuthCode): void {
    for (const tokenHash of code.tokenHashes) {
      this.tokens.delete(tokenHash);
      this.revoked.add(tokenHash);
    }
    code.tokenHashes = [];
  }

  getToken(token: string): AccessToken | undefined {
    const tokenHash = hash(token);
    const known = this.tokens.get(tokenHash);
    if (known) return known;
    if (this.revoked.has(tokenHash)) return undefined;

    // Not issued by this process (it restarted): trust the signature and its expiry instead.
    const dot = token.indexOf(".");
    if (dot < 1 || dot === token.length - 1) return undefined;
    const payload = token.slice(0, dot);
    if (!signatureMatches(token.slice(dot + 1), sign(payload))) return undefined;
    try {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
        u?: unknown; c?: unknown; s?: unknown; r?: unknown; e?: unknown;
      };
      if (typeof claims.u !== "string" || typeof claims.c !== "string" ||
          typeof claims.s !== "string" || typeof claims.r !== "string" || typeof claims.e !== "number") {
        return undefined;
      }
      return {
        userId: claims.u,
        clientId: claims.c,
        scopes: claims.s.split(" ").filter(Boolean),
        resource: claims.r,
        expiresAt: claims.e,
      };
    } catch {
      return undefined;
    }
  }

  /** Test seam: register a token with arbitrary claims (wrong audience, no scope, ...). */
  putToken(token: string, value: AccessToken): void {
    this.tokens.set(hash(token), value);
  }
}
