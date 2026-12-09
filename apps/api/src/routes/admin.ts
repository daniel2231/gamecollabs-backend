import { Router, type Request, type RequestHandler } from "express";
import multer from "multer";
import { z } from "zod";
import { Types } from "mongoose";
import {
  AdminCollabListQuery,
  ChangelogInput,
  ChangelogPatch,
  CollabInput,
  CollabPatch,
  CompanyInput,
  CompanyPatch,
  EntitySearchQuery,
  FeaturedPlacementInput,
  FollowUpListQuery,
  FollowUpResolution,
  Locale,
  MergeInput,
  ObjectIdString,
  PropertyInput,
  PropertyPatch,
  FEEDBACK_CATEGORIES,
  SUBMISSION_KINDS,
  SUBMISSION_STATUSES,
  TaxonomyTermInput,
  TaxonomyTermPatch,
  TransitionInput,
} from "@gamecollabs/schema";
import { principal, requireScope } from "../auth/principal.js";
import { HttpError, badRequest, notFound, parse } from "../lib/errors.js";
import { Collab } from "../models/collab.js";
import { Member } from "../models/member.js";
import { IngestRun, Submission } from "../models/support.js";
import {
  createDraft,
  duplicatesOf,
  duplicateCounts,
  getById,
  listAdmin,
  patchCollab,
  revisions,
  statusCounts,
  transition,
} from "../services/collabs.js";
import {
  createCompany,
  createProperty,
  listEntities,
  mergeEntities,
  searchEntities,
  setFeaturedOrder,
  updateEntity,
  type EntityType,
} from "../services/entities.js";
import { listFollowUps, resolveFollowUp } from "../services/followUps.js";
import { bookmarkCounts, followerCounts } from "../services/members.js";
import { adminMembersRouter } from "./adminMembers.js";
import { lookupCollabs } from "../services/ingest.js";
import { UPLOAD_MAX_BYTES, mirrorCover, storeUpload } from "../services/media.js";
import { collabAdmin, entitySummary, propertyAdminFields } from "../services/serialize.js";
import { changelogAdmin, createEntry, deleteEntry, listAll, updateEntry } from "../services/changelog.js";
import { createTerm, taxonomy, updateTerm } from "../services/taxonomy.js";

export const adminRouter: Router = Router();
adminRouter.use("/members", adminMembersRouter);

const id = (req: Request) => String(req.params.id);

/** `If-Match: 3` or `If-Match: "3"` → 3. */
function ifMatch(req: Request): number | null {
  const raw = req.get("if-match");
  if (!raw) return null;
  const n = Number(raw.replace(/^W\//, "").replace(/"/g, "").trim());
  if (!Number.isInteger(n) || n < 1) throw badRequest("invalid_if_match", "If-Match must be the collab rev");
  return n;
}

/* ---------------------------------------------------------------- collabs */

adminRouter.get("/collabs", requireScope("collabs:read_internal"), async (req, res) => {
  const page = await listAdmin(parse(AdminCollabListQuery, req.query));
  const [counts, duplicates, saved] = await Promise.all([statusCounts(), duplicateCounts(page.items), bookmarkCounts(page.items.map((d) => d._id))]);
  res.json({
    data: page.items.map((d, i) => ({ ...collabAdmin(d), duplicateCount: duplicates[i], bookmarkCount: saved.get(d._id.toString()) ?? 0 })),
    meta: { nextCursor: page.nextCursor, counts },
  });
});

/** Creates a draft (always `draft`) and returns possible duplicates. */
adminRouter.post("/collabs", requireScope("collabs:write"), async (req, res) => {
  const { doc, duplicates } = await createDraft(parse(CollabInput, req.body), principal(req));
  res.status(201).setHeader("etag", `"${doc.rev}"`).json({ data: collabAdmin(doc.toObject()), meta: { duplicates } });
});

adminRouter.get("/collabs/:id", requireScope("collabs:read_internal"), async (req, res) => {
  const doc = await getById(id(req));
  // How many members saved it: the editor warns before archiving (it drops out of their lists)
  const saved = await bookmarkCounts([doc._id]);
  res.setHeader("etag", `"${doc.rev}"`).json({ data: { ...collabAdmin(doc.toObject()), bookmarkCount: saved.get(doc._id.toString()) ?? 0 } });
});

adminRouter.patch("/collabs/:id", requireScope("collabs:write"), async (req, res) => {
  const doc = await patchCollab(id(req), parse(CollabPatch, req.body), ifMatch(req), principal(req));
  res.setHeader("etag", `"${doc.rev}"`).json({ data: collabAdmin(doc.toObject()) });
});

adminRouter.post("/collabs/:id/transition", requireScope("collabs:submit"), async (req, res) => {
  const doc = await transition(id(req), parse(TransitionInput, req.body), ifMatch(req), principal(req));
  res.setHeader("etag", `"${doc.rev}"`).json({ data: collabAdmin(doc.toObject()) });
});

adminRouter.get("/collabs/:id/revisions", requireScope("collabs:read_internal"), async (req, res) => {
  res.json({ data: await revisions(id(req)) });
});

adminRouter.get("/collabs/:id/duplicates", requireScope("collabs:read_internal"), async (req, res) => {
  res.json({ data: await duplicatesOf(id(req)) });
});

adminRouter.post("/collabs/:id/cover/mirror", requireScope("collabs:write"), async (req, res) => {
  const doc = await getById(id(req));
  const result = await mirrorCover(doc);
  res.json({ data: { result, collab: collabAdmin((await getById(id(req))).toObject()) } });
});

/* ---------------------------------------------------------------- follow-ups */

/** Re-check queue: `due`, `proposals` (changes found for collabs under review/published), `escalated`. */
adminRouter.get("/followups", requireScope("collabs:read_internal"), async (req, res) => {
  res.json({ data: await listFollowUps(parse(FollowUpListQuery, req.query)) });
});

/** Applies (as a normal PATCH, If-Match required) or dismisses the pending follow-up proposal. */
adminRouter.post("/collabs/:id/followup", requireScope("collabs:write"), async (req, res) => {
  const doc = await resolveFollowUp(id(req), parse(FollowUpResolution, req.body), ifMatch(req), principal(req));
  res.setHeader("etag", `"${doc.rev}"`).json({ data: collabAdmin(doc.toObject()) });
});

/* ---------------------------------------------------------------- media */

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 5, parts: 6 } });

/** multipart field `file`; multer's own errors become the API's error envelope. */
const singleFile: RequestHandler = (req, res, next) => {
  upload.single("file")(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      return next(err.code === "LIMIT_FILE_SIZE" ? new HttpError(413, "payload_too_large", "image is larger than 5MB") : badRequest("invalid_upload", err.message));
    }
    next(err);
  });
};

/** Cover upload: re-encoded to WebP and stored under a content-hash key; link it with PATCH cover.storageKey. */
adminRouter.post("/media", requireScope("collabs:write"), singleFile, async (req, res) => {
  if (!req.file) throw badRequest("file_required", "send the image as multipart field `file`");
  res.status(201).json({ data: await storeUpload(req.file.buffer) });
});

/* ---------------------------------------------------------------- entities */

const AdminLocale = z.object({ locale: Locale.default("ko") });

type EntityHit = Awaited<ReturnType<typeof searchEntities>>[number];

/** Search/list item; properties also carry their home placement (`featuredOrder`, `image`). */
function entityHit(type: EntityType, hit: EntityHit, locale: z.infer<typeof Locale>, tax: Awaited<ReturnType<typeof taxonomy>>) {
  return { ...entitySummary(hit.doc, locale, tax), ...(type === "property" ? propertyAdminFields(hit.doc) : {}), exact: hit.exact };
}

/** Adds how many members follow each entity (home placement, merges). */
async function withFollowers<T extends { id: string }>(type: EntityType, rows: T[]) {
  const counts = await followerCounts(
    type,
    rows.map((r) => new Types.ObjectId(r.id)),
  );
  return rows.map((r) => ({ ...r, followerCount: counts.get(r.id) ?? 0 }));
}

/** Stored document; a property's image in the same form as a collab cover in the admin API. */
function entityDoc(type: EntityType, doc: { toObject(): Record<string, unknown> & Parameters<typeof propertyAdminFields>[0] }) {
  const obj = doc.toObject();
  return type === "property" ? { ...obj, ...propertyAdminFields(obj) } : obj;
}

function entityRoutes(type: EntityType, path: string, input: z.ZodType, patch: z.ZodType) {
  adminRouter.get(`/${path}`, requireScope("collabs:read_internal"), async (req, res) => {
    const q = parse(EntitySearchQuery, req.query);
    const { locale } = parse(AdminLocale, req.query);
    const tax = await taxonomy();
    const hits = q.q ? await searchEntities(type, q.q, q.limit ?? 10) : await listEntities(type, q.limit ?? 1000);
    res.json({ data: await withFollowers(type, hits.map((h) => entityHit(type, h, locale, tax))) });
  });
  adminRouter.post(`/${path}`, requireScope("entities:write"), async (req, res) => {
    const body = parse(input, req.body);
    const doc = type === "property" ? await createProperty(body as PropertyInput) : await createCompany(body as CompanyInput);
    res.status(201).json({ data: entityDoc(type, doc) });
  });
  adminRouter.patch(`/${path}/:id`, requireScope("entities:write"), async (req, res) => {
    const doc = await updateEntity(type, id(req), parse(patch, req.body) as PropertyPatch | CompanyPatch);
    res.json({ data: entityDoc(type, doc) });
  });
  adminRouter.post(`/${path}/:id/merge`, requireScope("entities:merge"), async (req, res) => {
    const { from } = parse(MergeInput, req.body);
    const doc = await mergeEntities(type, id(req), from, principal(req));
    res.json({ data: entityDoc(type, doc) });
  });
}
/** Replaces the home "browse by IP" row with `ids` in order (positions 1, 2, …); returns it like the list. */
adminRouter.put("/properties/featured", requireScope("entities:write"), async (req, res) => {
  const { ids } = parse(FeaturedPlacementInput, req.body);
  const { locale } = parse(AdminLocale, req.query);
  const [docs, tax] = await Promise.all([setFeaturedOrder(ids), taxonomy()]);
  res.json({ data: await withFollowers("property", docs.map((doc) => entityHit("property", { doc, exact: false }, locale, tax))) });
});
entityRoutes("property", "properties", PropertyInput, PropertyPatch);
entityRoutes("company", "companies", CompanyInput, CompanyPatch);

/** Existing entities and duplicate collab candidates for a name (autocomplete, dedupe). */
adminRouter.get("/match", requireScope("ingest:read"), async (req, res) => {
  const { name } = parse(z.object({ name: z.string().trim().min(1).max(200) }), req.query);
  const { locale } = parse(AdminLocale, req.query);
  const tax = await taxonomy();
  const [properties, companies, collabs] = await Promise.all([
    searchEntities("property", name, 10),
    searchEntities("company", name, 10),
    lookupCollabs({ q: name, limit: 10 }),
  ]);
  res.json({
    data: {
      properties: properties.map((h) => entityHit("property", h, locale, tax)),
      companies: companies.map((h) => entityHit("company", h, locale, tax)),
      collabs,
    },
  });
});

/* ---------------------------------------------------------------- taxonomy */

adminRouter.get("/taxonomies", requireScope("collabs:read_internal"), async (_req, res) => {
  res.json({ data: (await taxonomy()).terms(undefined, { includeDeprecated: true }) });
});

adminRouter.post("/taxonomies", requireScope("taxonomy:write"), async (req, res) => {
  res.status(201).json({ data: await createTerm(parse(TaxonomyTermInput, req.body)) });
});

adminRouter.patch("/taxonomies/:key", requireScope("taxonomy:write"), async (req, res) => {
  const { term, parentChanged } = await updateTerm(String(req.params.key), parse(TaxonomyTermPatch, req.body));
  res.json({ data: term, meta: parentChanged ? { note: "run the reindex-facets job to refresh collab facets" } : {} });
});

/* ---------------------------------------------------------------- changelog */

/** Every entry, drafts included, newest first. */
adminRouter.get("/changelog", requireScope("changelog:write"), async (_req, res) => {
  res.json({ data: (await listAll()).map(changelogAdmin) });
});

adminRouter.post("/changelog", requireScope("changelog:write"), async (req, res) => {
  res.status(201).json({ data: changelogAdmin(await createEntry(parse(ChangelogInput, req.body), principal(req))) });
});

adminRouter.patch("/changelog/:id", requireScope("changelog:write"), async (req, res) => {
  res.json({ data: changelogAdmin(await updateEntry(id(req), parse(ChangelogPatch, req.body), principal(req))) });
});

adminRouter.delete("/changelog/:id", requireScope("changelog:write"), async (req, res) => {
  await deleteEntry(id(req));
  res.status(204).end();
});

/* ---------------------------------------------------------------- operations */

const PageQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) });

adminRouter.get("/ingest-runs", requireScope("ops:read"), async (req, res) => {
  const { limit } = parse(PageQuery, req.query);
  res.json({ data: await IngestRun.find().sort({ createdAt: -1 }).limit(limit).lean() });
});

const SubmissionListQuery = PageQuery.extend({
  status: z.enum(SUBMISSION_STATUSES).optional(),
  kind: z.enum(SUBMISSION_KINDS).optional(),
  category: z.enum(FEEDBACK_CATEGORIES).optional(),
});

type SubmissionDoc = {
  _id: Types.ObjectId;
  kind?: string | null;
  status: string;
  url?: string | null;
  note?: string | null;
  locale?: string | null;
  collabId?: Types.ObjectId | null;
  category?: string | null;
  path?: string | null;
  memberId?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Submissions with the linked collab (correction target, or the collab made from a tip)
 * and the member who sent a feedback resolved for the queue.
 */
async function serializeSubmissions(docs: SubmissionDoc[]) {
  const ids = [...new Set(docs.flatMap((d) => (d.collabId ? [String(d.collabId)] : [])))];
  const memberIds = [...new Set(docs.flatMap((d) => (d.memberId ? [String(d.memberId)] : [])))];
  const [collabs, members] = await Promise.all([
    ids.length ? Collab.find({ _id: { $in: ids } }, { slug: 1, status: 1, i18n: 1 }).lean() : [],
    memberIds.length ? Member.find({ _id: { $in: memberIds } }, { username: 1, globalName: 1 }).lean() : [],
  ]);
  const byId = new Map(collabs.map((c) => [String(c._id), c]));
  const memberById = new Map(members.map((m) => [String(m._id), { id: String(m._id), name: m.globalName || m.username }]));
  return docs.map((d) => {
    const c = d.collabId ? byId.get(String(d.collabId)) : undefined;
    return {
      id: String(d._id),
      kind: d.kind ?? "tip",
      status: d.status,
      url: d.url ?? null,
      note: d.note ?? null,
      locale: d.locale ?? null,
      collab: c ? { id: String(c._id), slug: c.slug, status: c.status, title: { ko: c.i18n?.ko?.title ?? "", en: c.i18n?.en?.title ?? "" } } : null,
      category: d.category ?? null,
      path: d.path ?? null,
      member: (d.memberId && memberById.get(String(d.memberId))) || null,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    };
  });
}

adminRouter.get("/submissions", requireScope("ops:read"), async (req, res) => {
  const { limit, status, kind, category } = parse(SubmissionListQuery, req.query);
  const [docs, open] = await Promise.all([
    Submission.find({ ...(status ? { status } : {}), ...(kind ? { kind } : {}), ...(category ? { category } : {}) }).sort({ createdAt: -1 }).limit(limit).lean<SubmissionDoc[]>(),
    // Open reports per kind; documents from before `kind` existed are tips.
    Submission.aggregate<{ _id: string; n: number }>([{ $match: { status: "new" } }, { $group: { _id: { $ifNull: ["$kind", "tip"] }, n: { $sum: 1 } } }]),
  ]);
  const counts = Object.fromEntries(SUBMISSION_KINDS.map((k) => [k, open.find((o) => o._id === k)?.n ?? 0]));
  res.json({ data: await serializeSubmissions(docs), meta: { counts } });
});

adminRouter.patch("/submissions/:id", requireScope("collabs:submit"), async (req, res) => {
  const body = parse(z.object({ status: z.enum(SUBMISSION_STATUSES), collabId: ObjectIdString.optional() }), req.body);
  const { id } = parse(z.object({ id: ObjectIdString }), req.params);
  const doc = await Submission.findByIdAndUpdate(id, body, { returnDocument: "after" }).lean<SubmissionDoc>();
  if (!doc) throw notFound("submission");
  res.json({ data: (await serializeSubmissions([doc]))[0] });
});
