import type { FbPage, PageReport, PostInsights, UnrepliedComment } from "./service.js";

/** Shared surface for the live Graph client and the dev/test mock. */
export interface PagesService {
  listPages(): Promise<FbPage[]>;
  pageReport(pageId: string, period: "day" | "week" | "days_28"): Promise<PageReport>;
  postInsights(postId: string): Promise<PostInsights>;
  unrepliedComments(pageId: string, sinceIso: string, limit: number): Promise<UnrepliedComment[]>;
}

export const DEMO_PAGE_ID = "page-demo-1";

export class MockPagesService implements PagesService {
  async listPages(): Promise<FbPage[]> {
    return [
      { id: DEMO_PAGE_ID, name: "صفحة تقني التجريبية", followers: 128 },
      { id: "page-demo-2", name: "Elaswany Studios Demo", followers: 57 },
    ];
  }

  async pageReport(pageId: string, period: "day" | "week" | "days_28"): Promise<PageReport> {
    return {
      pageId,
      name: pageId === DEMO_PAGE_ID ? "صفحة تقني التجريبية" : "Elaswany Studios Demo",
      followers: 128,
      period,
      impressions: 4120,
      reach: 2980,
      engagedUsers: 312,
      topPosts: [await this.postInsights(`${pageId}_post_1`)],
    };
  }

  async postInsights(postId: string): Promise<PostInsights> {
    return {
      postId,
      createdTime: "2026-12-01T15:00:00+0000",
      messageExcerpt: "منشور تجريبي عن إعدادات الشحن الصحيحة",
      impressions: 983,
      reach: 870,
      engagedUsers: 96,
      clicks: 41,
      reactions: { like: 30, love: 5, haha: 1, wow: 2, sad: 0, angry: 0 },
      commentsCount: 7,
      sharesCount: 3,
    };
  }

  async unrepliedComments(pageId: string, _sinceIso: string, limit: number): Promise<UnrepliedComment[]> {
    const all: UnrepliedComment[] = [
      {
        commentId: "c1",
        postId: `${pageId}_post_1`,
        postExcerpt: "منشور تجريبي عن إعدادات الشحن الصحيحة",
        commenterName: "مستخدم تجريبي",
        message: "ينفع على موديل 2023؟",
        createdTime: "2026-12-01T17:20:00+0000",
        permalink: "https://facebook.com/demo/c1",
      },
      {
        commentId: "c2",
        postId: `${pageId}_post_1`,
        postExcerpt: "منشور تجريبي عن إعدادات الشحن الصحيحة",
        commenterName: "زائر",
        message: "الفيديو واقف عند 0:44",
        createdTime: "2026-12-01T18:02:00+0000",
        permalink: "https://facebook.com/demo/c2",
      },
    ];
    return all.slice(0, limit);
  }
}
