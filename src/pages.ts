import type { FastifyInstance, FastifyReply } from "fastify";
import { READ_SCOPE } from "./config.js";
import { ICON_SVG, STYLES_CSS } from "./assets.js";

const htmlEscape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function layout(title: string, body: string, consent = false): string {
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
    <p class="secondary" dir="auto">Elaswany Studios — نظم وتشغيل: البريمو</p></footer>
  </div>
</body>
</html>`;
}

function sendHtml(reply: FastifyReply, html: string, formAction = "'none'"): FastifyReply {
  return reply
    .type("text/html; charset=utf-8")
    .header("referrer-policy", formAction === "'none'" ? "no-referrer" : "strict-origin")
    .header("content-security-policy", `default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action ${formAction}`)
    .header("x-content-type-options", "nosniff")
    .send(html);
}

export function consentHtml(clientId: string, txn: string, redirectUri: string): { html: string; formAction: string } {
  const html = layout("Link Elaswany Pages", `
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
      </form>`, true);
  return { html, formAction: `'self' ${new URL(redirectUri).origin}` };
}

export function consentErrorHtml(reason: string): string {
  return layout("Cannot continue", `
      <p>${htmlEscape(reason)}</p>
      <p>Start again from the requesting app.</p>`, true);
}

export function renderConsent(reply: FastifyReply, clientId: string, txn: string, redirectUri: string): FastifyReply {
  const { html, formAction } = consentHtml(clientId, txn, redirectUri);
  return sendHtml(reply, html, formAction);
}

export function renderConsentError(reply: FastifyReply, reason: string): FastifyReply {
  return sendHtml(reply.status(400), consentErrorHtml(reason));
}

/** The public HTML pages, keyed by path, shared by the Fastify app and the Workers entry. */
export function publicPages(baseUrl: string): Record<string, string> {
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
          <li><code>get_pages_report</code> — page insights for a day, week or 28 days, with top posts.</li>
          <li><code>list_unreplied_comments</code> — comments on recent posts with no page reply yet.</li>
          <li><code>get_post_insights</code> — detailed metrics for one post.</li>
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
        <p>Data is used only to fulfill the request it was fetched for. Comment and post content is not stored after the response is sent, is never sold, and is never used for advertising, profiling, or model training.</p>
        <p>Access tokens are not kept in a database of issued tokens. Each token is a signed value that carries, inside itself, which client it was issued to, the scope, the resource and its expiry; the connector verifies the signature with a key held only on the server and accepts the token until it expires, one hour after it was issued. Consent requests and authorization codes are likewise signed values passed through the browser: they are not stored server-side, and they expire after ten minutes and two minutes respectively.</p>
        <p>The one record the connector keeps is a revocation list. When a token is revoked — for example because its authorization code was presented twice — a fingerprint of that token is written to a key-value store and kept until the token would have expired anyway, so a revoked token stays revoked even after the service restarts. No token, comment or post content is written there.</p>
        <p>Server logs record tool calls without access tokens or comment content. To have a token revoked, contact <a href="mailto:support@elaswanystudios.dpdns.org">support@elaswanystudios.dpdns.org</a>.</p>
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

  return { "/": landing, "/privacy": privacy, "/terms": terms, "/support": support };
}

export function registerPublicRoutes(app: FastifyInstance, baseUrl: string): void {
  for (const [path, html] of Object.entries(publicPages(baseUrl))) {
    app.get(path, async (_request, reply) => sendHtml(reply, html));
  }

  for (const [file, type, body] of [["icon.svg", "image/svg+xml", ICON_SVG], ["styles.css", "text/css; charset=utf-8", STYLES_CSS]] as const) {
    app.get(`/${file}`, async (_request, reply) => reply.type(type).header("x-content-type-options", "nosniff").send(body));
  }
}
