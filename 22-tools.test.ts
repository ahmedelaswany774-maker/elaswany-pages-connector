import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { MockPagesService, DEMO_PAGE_ID } from "./fb/mock.js";
import { FacebookService, FbError } from "./fb/service.js";
import { getPagesReport, listUnrepliedComments, getPostInsights } from "./tools.js";
import { READ_SCOPE } from "./config.js";
import type { AuthInfo } from "@modelcontextprotocol/server";

const auth: AuthInfo = {
  token: "t",
  clientId: "c",
  scopes: [READ_SCOPE],
  extra: { userId: "u" },
  resource: new URL("http://127.0.0.1/mcp"),
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

describe("read tools with the mock service", () => {
  const mock = new MockPagesService();

  test("get_pages_report returns a report per page with read scope", async () => {
    const res = await getPagesReport(mock, auth, {});
    assert.equal(res.isError, undefined);
    const pages = (res.structuredContent as any).pages;
    assert.equal(pages.length, 2);
    assert.equal(pages[0].pageId, DEMO_PAGE_ID);
    assert.equal(pages[0].topPosts.length, 1);
  });

  test("get_pages_report honors page_ids and period", async () => {
    const res = await getPagesReport(mock, auth, { page_ids: ["page-demo-2"], period: "days_28" });
    const pages = (res.structuredContent as any).pages;
    assert.equal(pages.length, 1);
    assert.equal(pages[0].period, "days_28");
  });

  test("tools reject a caller without the read scope", async () => {
    const noScope: AuthInfo = { ...auth, scopes: [] };
    for (const res of [
      await getPagesReport(mock, noScope, {}),
      await listUnrepliedComments(mock, noScope, { page_id: DEMO_PAGE_ID }),
      await getPostInsights(mock, noScope, { post_id: "p1" }),
    ]) {
      assert.equal(res.isError, true);
      assert.match((res.content as any)[0].text, /pages:read/);
      assert.equal(res.structuredContent, undefined);
    }
  });

  test("list_unreplied_comments returns comments and clamps the limit", async () => {
    const res = await listUnrepliedComments(mock, auth, { page_id: DEMO_PAGE_ID, limit: 1 });
    const comments = (res.structuredContent as any).comments;
    assert.equal(comments.length, 1);
    assert.equal(comments[0].commentId, "c1");
  });
});

describe("FacebookService against a stubbed Graph API", () => {
  function stubFetch(routes: Record<string, any>) {
    const calls: string[] = [];
    const fetchImpl = async (url: string) => {
      calls.push(url);
      for (const [needle, body] of Object.entries(routes)) {
        if (url.includes(needle)) {
          const status = body?.error ? 400 : 200;
          return { ok: status === 200, status, json: async () => body };
        }
      }
      return { ok: false, status: 404, json: async () => ({ error: { code: 100, message: "not found" } }) };
    };
    return { calls, fetchImpl };
  }

  test("listPages maps /me/accounts", async () => {
    const { fetchImpl } = stubFetch({
      "me/accounts": { data: [{ id: "1", name: "صفحة تقني", followers_count: 905 }] },
    });
    const fb = new FacebookService("tok", "v21.0", fetchImpl);
    const pages = await fb.listPages();
    assert.deepEqual(pages, [{ id: "1", name: "صفحة تقني", followers: 905 }]);
  });

  test("pageReport aggregates insights and top posts", async () => {
    const { fetchImpl } = stubFetch({
      "/insights": { data: [{ name: "page_impressions", values: [{ value: 1000 }] }] },
      "/posts": { data: [] },
      "followers_count": { name: "P", followers_count: 10 },
    });
    const fb = new FacebookService("tok", "v21.0", fetchImpl);
    const report = await fb.pageReport("1", "week");
    assert.equal(report.impressions, 1000);
    assert.equal(report.followers, 10);
    assert.deepEqual(report.topPosts, []);
  });

  test("unrepliedComments skips the page's own comments and replied threads", async () => {
    const { fetchImpl } = stubFetch({
      "/posts": { data: [{ id: "p1", message: "post", created_time: "2026-12-01T00:00:00+0000" }] },
      "/comments": {
        data: [
          { id: "c1", from: { id: "user1", name: "A" }, message: "hi", created_time: "2026-12-01T01:00:00+0000", comments: { data: [] } },
          { id: "c2", from: { id: "user2", name: "B" }, message: "thanks", created_time: "2026-12-01T02:00:00+0000", comments: { data: [{ id: "r1", from: { id: "PAGE" } }] } },
          { id: "c3", from: { id: "PAGE" }, message: "own", created_time: "2026-12-01T03:00:00+0000" },
        ],
      },
    });
    const fb = new FacebookService("tok", "v21.0", fetchImpl);
    const out = await fb.unrepliedComments("PAGE", "2026-11-30T00:00:00.000Z", 50);
    assert.deepEqual(out.map((c) => c.commentId), ["c1"]);
  });

  test("a rate-limit Graph error is classified", async () => {
    const { fetchImpl } = stubFetch({
      "me/accounts": { error: { code: 17, message: "rate limit" } },
    });
    const fb = new FacebookService("tok", "v21.0", fetchImpl);
    await assert.rejects(fb.listPages(), (e: FbError) => e.rateLimited && !e.authFailed);
  });

  test("an expired token (190) is classified as auth failure", async () => {
    const { fetchImpl } = stubFetch({
      "me/accounts": { error: { code: 190, message: "token expired" } },
    });
    const fb = new FacebookService("tok", "v21.0", fetchImpl);
    await assert.rejects(fb.listPages(), (e: FbError) => e.authFailed);
  });
});
