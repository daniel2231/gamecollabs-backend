import { describe, expect, it } from "vitest";
import { CollabInput, CollabListQuery, CompanyInput, IngestCandidate, PeriodInput, PropertyInput, SubmissionInput, TransitionInput } from "../src/index.js";

describe("shared schemas", () => {
  it("parses list queries from comma lists and repeated params", () => {
    const q = CollabListQuery.parse({ platform: "platform.mobile,platform.pc", region: ["region.korea", "region.japan"], limit: "10" });
    expect(q).toMatchObject({ platform: ["platform.mobile", "platform.pc"], region: ["region.korea", "region.japan"], limit: 10, locale: "ko", sort: "current" });
    expect(CollabListQuery.safeParse({ platform: "region.korea" }).success).toBe(false);
    expect(CollabListQuery.safeParse({ limit: "500" }).success).toBe(false);
  });

  it("validates periods", () => {
    expect(PeriodInput.safeParse({ start: "2026-10-05", end: "2026-10-01" }).success).toBe(false);
    expect(PeriodInput.safeParse({ end: "2026-10-01" }).success).toBe(false);
    expect(PeriodInput.safeParse({ start: "2026-10", endKind: "permanent" }).success).toBe(true);
    expect(PeriodInput.safeParse({ start: "2026-10-01", end: "2026-10-31", endKind: "tba" }).success).toBe(false);
  });

  it("validates conditional ends", () => {
    const note = { ko: "재고 소진 시 종료", en: "While stocks last" };
    expect(PeriodInput.safeParse({ start: "2026-11-04", endKind: "conditional", endCondition: "sold_out", endNote: note }).success).toBe(true);
    expect(PeriodInput.safeParse({ start: "2026-11-06", endKind: "conditional", endCondition: "tied_event", expectedEnd: "2026-12" }).success).toBe(true);
    // a condition is required, and no end date
    expect(PeriodInput.safeParse({ start: "2026-11-04", endKind: "conditional" }).success).toBe(false);
    expect(PeriodInput.safeParse({ start: "2026-11-04", end: "2026-11-30", endKind: "conditional", endCondition: "sold_out" }).success).toBe(false);
    // condition fields only on conditional periods
    expect(PeriodInput.safeParse({ start: "2026-11-04", endKind: "tba", endCondition: "sold_out" }).success).toBe(false);
    expect(PeriodInput.safeParse({ start: "2026-11-04", end: "2026-11-30", expectedEnd: "2026-12" }).success).toBe(false);
    // expected end not before start (month comparison)
    expect(PeriodInput.safeParse({ start: "2026-11-04", endKind: "conditional", endCondition: "other", expectedEnd: "2026-10" }).success).toBe(false);
    expect(PeriodInput.safeParse({ start: "2026-11-04", endKind: "conditional", endCondition: "other", expectedEnd: "2026-11" }).success).toBe(true);
    // expectedStart: a rough start window, only while the start is not out.
    expect(PeriodInput.safeParse({ endKind: "tba", expectedStart: "2027-09" }).success).toBe(true);
    expect(PeriodInput.safeParse({ start: "2027-09-10", endKind: "tba", expectedStart: "2027-09" }).success).toBe(false);
  });

  const i18n = { ko: { title: "게임 × IP", summary: "요약" }, en: { title: "Game x IP", summary: "Summary" } };

  it("requires a source and a linked or named party", () => {
    expect(CollabInput.safeParse({ i18n, sources: [] }).success).toBe(false);
    expect(CollabInput.safeParse({ i18n, sources: [{ url: "ftp://x" }] }).success).toBe(false);
    expect(CollabInput.safeParse({ i18n, sources: [{ url: "https://x.com" }], parties: [{ role: "host" }] }).success).toBe(false);
    expect(CollabInput.safeParse({ i18n, sources: [{ url: "https://x.com" }], parties: [{ role: "host", name: { ko: "게임", en: "Game" } }] }).success).toBe(true);
  });

  it("requires Korean and English everywhere", () => {
    const sources = [{ url: "https://x.com" }];
    expect(CollabInput.safeParse({ sources }).success).toBe(false);
    expect(CollabInput.safeParse({ sources, i18n: { ko: i18n.ko } }).success).toBe(false);
    expect(CollabInput.safeParse({ sources, i18n: { ...i18n, en: { title: "Game x IP", summary: "" } } }).success).toBe(false);
    expect(CollabInput.safeParse({ sources, i18n: { ...i18n, ko: { ...i18n.ko, note: "메모" } } }).success).toBe(false);
    expect(CollabInput.safeParse({ sources, i18n, parties: [{ role: "host", name: { en: "Game" } }] }).success).toBe(false);
    expect(CollabInput.safeParse({ sources, i18n, cover: { originalUrl: "https://x.com/a.jpg", alt: { ko: "대표 이미지" } } }).success).toBe(false);
    expect(PropertyInput.safeParse({ slug: "game", kind: "partner_category.game", name: { en: "Game" } }).success).toBe(false);
    expect(PropertyInput.safeParse({ slug: "game", kind: "partner_category.game", name: { ko: "게임", en: "Game" } }).success).toBe(true);
    expect(CompanyInput.safeParse({ slug: "co", name: { ko: "회사" } }).success).toBe(false);
  });

  it("requires both languages for ingest candidates", () => {
    const base = { game: { name: "G" }, partner: { name: "P" }, period: { start: "2026-10-01" }, sources: [{ url: "https://x.com" }] };
    const summary = { ko: "요약", en: "Summary" };
    expect(IngestCandidate.safeParse({ ...base, summary, title: { en: "G x P" } }).success).toBe(false);
    expect(IngestCandidate.safeParse({ ...base, summary: { ko: "요약" }, title: { ko: "G × P", en: "G x P" } }).success).toBe(false);
    expect(IngestCandidate.safeParse({ ...base, summary, title: { ko: "G × P", en: "G x P" } }).success).toBe(true);
    // An unannounced start date is allowed; an end date without a start is not.
    const { period: _p, ...undated } = base;
    expect(IngestCandidate.safeParse({ ...undated, summary, title: { ko: "G × P", en: "G x P" } }).success).toBe(true);
    expect(IngestCandidate.safeParse({ ...undated, period: { end: "2026-12-31" }, summary, title: { ko: "G × P", en: "G x P" } }).success).toBe(false);
    // Conditional ends are set by admins and follow-ups, not by submissions.
    expect(IngestCandidate.safeParse({ ...undated, period: { start: "2026-11-04", endKind: "conditional" }, summary, title: { ko: "G × P", en: "G x P" } }).success).toBe(false);
  });

  it("requires a reason to reject", () => {
    expect(TransitionInput.safeParse({ action: "reject" }).success).toBe(false);
    expect(TransitionInput.safeParse({ action: "reject", reason: "dup" }).success).toBe(true);
  });
});

describe("patch schemas", () => {
  it("do not fill in defaults for fields that are not sent", async () => {
    const { CollabPatch, PropertyPatch, CompanyPatch } = await import("../src/index.js");
    expect(CollabPatch.parse({ companies: [] })).toEqual({ companies: [] });
    expect(PropertyPatch.parse({ slug: "x" })).toEqual({ slug: "x" });
    expect(CompanyPatch.parse({ country: "JP" })).toEqual({ country: "JP" });
    expect(CollabPatch.safeParse({ period: { start: "soon" } }).success).toBe(false);
  });
});

describe("SubmissionInput feedback", () => {
  const base = { kind: "feedback", category: "bug", note: "Filters reset after paging.", member: "0123456789abcdef01234567" } as const;
  it("accepts member feedback with an optional site path", () => {
    expect(SubmissionInput.safeParse(base).success).toBe(true);
    expect(SubmissionInput.safeParse({ ...base, path: "/en/collabs/foo?x=1" }).success).toBe(true);
  });
  it("requires member, category and a 5+ character note, and rejects non-site paths and collab", () => {
    const issues = (v: Record<string, unknown>) => SubmissionInput.safeParse(v).error?.issues.map((i) => i.path.join("."));
    expect(issues({ kind: "feedback", note: "hi" })).toEqual(expect.arrayContaining(["category", "member", "note"]));
    expect(issues({ ...base, path: "https://example.com/" })).toEqual(["path"]);
    expect(issues({ ...base, path: "//example.com/" })).toEqual(["path"]);
    expect(issues({ ...base, path: "/a b" })).toEqual(["path"]);
    expect(issues({ ...base, collab: "some-collab" })).toEqual(["collab"]);
  });
  it("keeps feedback-only fields off tips and corrections", () => {
    const issues = SubmissionInput.safeParse({ url: "https://example.com/n", category: "bug", path: "/ko" }).error?.issues.map((i) => i.path.join("."));
    expect(issues).toEqual(["category", "path"]);
  });
});

describe("YouTube videos", () => {
  it("reads the video id from the usual YouTube links", async () => {
    const { youtubeIdOf } = await import("../src/index.js");
    const id = "dQw4w9WgXcQ";
    for (const link of [
      id,
      `https://www.youtube.com/watch?v=${id}`,
      `https://m.youtube.com/watch?feature=share&v=${id}&t=10s`,
      `youtube.com/watch?v=${id}`,
      `https://youtu.be/${id}?si=abc`,
      `https://www.youtube.com/embed/${id}`,
      `https://www.youtube-nocookie.com/embed/${id}?start=5`,
      `https://www.youtube.com/shorts/${id}`,
      `https://www.youtube.com/live/${id}`,
    ]) {
      expect(youtubeIdOf(link), link).toBe(id);
    }
    for (const bad of ["", "not a video", "https://vimeo.com/123456789", `https://evil.example/watch?v=${id}`, "https://www.youtube.com/@channel", "https://youtu.be/short"]) {
      expect(youtubeIdOf(bad), bad).toBeNull();
    }
  });

  it("stores links as ids and refuses the same video twice", async () => {
    const { CollabPatch } = await import("../src/index.js");
    expect(CollabPatch.parse({ videos: [{ youtubeId: "https://youtu.be/dQw4w9WgXcQ" }] })).toEqual({ videos: [{ youtubeId: "dQw4w9WgXcQ" }] });
    expect(CollabPatch.safeParse({ videos: [{ youtubeId: "dQw4w9WgXcQ" }, { youtubeId: "https://youtu.be/dQw4w9WgXcQ" }] }).success).toBe(false);
    expect(CollabPatch.safeParse({ videos: [{ youtubeId: "https://example.com/video.mp4" }] }).success).toBe(false);
    expect(CollabPatch.safeParse({ videos: [{ youtubeId: "dQw4w9WgXcQ", title: { ko: "PV" } }] }).success).toBe(false);
  });
});
