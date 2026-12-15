import { Schema, model, type HydratedDocument, type InferSchemaType } from "mongoose";
import {
  COLLAB_STATUSES,
  COMPANY_ROLES,
  END_CONDITIONS,
  END_KINDS,
  FOLLOW_UP_REASONS,
  ORIGIN_TYPES,
  PARTY_ROLES,
  PRECISIONS,
  SOURCE_TYPES,
} from "@gamecollabs/schema";
import { indexTokens } from "../lib/text.js";
import { untilOfPeriod, type Precision } from "../lib/period.js";
import { followUpReasonOf, followUpReset } from "../lib/followUp.js";
import { taxonomy } from "../services/taxonomy.js";

const str = { type: String, default: null };

/** Title and summary are required in both languages; the note is optional. */
const requiredText = { type: String, required: true, trim: true };
const localeText = new Schema({ title: requiredText, summary: requiredText, note: str }, { _id: false });
const snapshotName = new Schema({ ko: str, en: str }, { _id: false });

const partySchema = new Schema(
  {
    /** null only in drafts whose party has not been linked to a property yet. */
    propertyId: { type: Schema.Types.ObjectId, ref: "Property", default: null },
    slug: str,
    role: { type: String, enum: PARTY_ROLES, required: true },
    kind: str,
    name: { type: snapshotName, default: () => ({}) },
  },
  { _id: false },
);

const companyRefSchema = new Schema(
  {
    companyId: { type: Schema.Types.ObjectId, ref: "Company", required: true },
    slug: str,
    role: { type: String, enum: COMPANY_ROLES, required: true },
    name: { type: snapshotName, default: () => ({}) },
  },
  { _id: false },
);

const sourceSchema = new Schema(
  {
    url: { type: String, required: true },
    title: str,
    publisher: str,
    type: { type: String, enum: SOURCE_TYPES, default: "press" },
    isPrimary: { type: Boolean, default: false },
    accessedAt: { type: Date, default: null },
    lastCheckedAt: { type: Date, default: null },
    httpStatus: { type: Number, default: null },
    archiveUrl: str,
  },
  { _id: false },
);

const venueSchema = new Schema(
  {
    name: { type: snapshotName, required: true },
    address: str,
    url: str,
  },
  { _id: false },
);
const videoSchema = new Schema(
  {
    youtubeId: { type: String, required: true },
    title: { type: snapshotName, default: null },
  },
  { _id: false },
);

const coverSchema = new Schema(
  {
    storageKey: str,
    originalUrl: str,
    credit: str,
    alt: { type: snapshotName, default: () => ({}) },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    mirrorError: str,
  },
  { _id: false },
);

const collabSchema = new Schema(
  {
    slug: { type: String, required: true },
    status: { type: String, enum: COLLAB_STATUSES, default: "draft", required: true },
    i18n: {
      ko: { type: localeText, required: true },
      en: { type: localeText, required: true },
    },
    parties: { type: [partySchema], default: [] },
    companies: { type: [companyRefSchema], default: [] },
    category: str,
    regions: { type: [String], default: [] },
    platforms: { type: [String], default: [] },
    collabTypes: { type: [String], default: [] },
    facetKeys: { type: [String], default: [] },
    period: {
      start: { type: Date, default: null },
      end: { type: Date, default: null },
      precision: { type: String, enum: PRECISIONS, default: "unknown" },
      endKind: { type: String, enum: END_KINDS, default: "fixed" },
      /** `conditional` only: why there is no end date, the condition as stated, and an approximate end if a source gives one. */
      endCondition: { type: String, enum: [...END_CONDITIONS, null], default: null },
      endNote: { type: new Schema({ ko: str, en: str }, { _id: false }), default: null },
      expectedEnd: { type: Date, default: null },
      expectedPrecision: { type: String, enum: ["day", "month", null], default: null },
      /** No `start` yet: first day of the rough window a source gives ("early 2027"); schedules re-checks only. */
      expectedStart: { type: Date, default: null },
      expectedStartPrecision: { type: String, enum: ["day", "month", null], default: null },
      /** Exclusive end instant (see `untilOfPeriod`); makes phase filters a range query. */
      until: { type: Date, default: null },
    },
    /** Announced without saying what it adds (items, skins, events); re-checked until cleared. */
    contentTba: { type: Boolean, default: false },
    sources: {
      type: [sourceSchema],
      validate: { validator: (v: unknown[]) => v.length >= 1, message: "at least one source is required" },
    },
    cover: { type: coverSchema, default: null },
    /** Offline collabs: shops/venues where it takes place. */
    venues: { type: [venueSchema], default: [] },
    /** Official YouTube videos (trailer, PV), in display order. */
    videos: { type: [videoSchema], default: [] },
    review: {
      createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      reviewedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      publishedAt: { type: Date, default: null },
      rejection: {
        type: new Schema({ reason: String, at: Date, by: Schema.Types.ObjectId }, { _id: false }),
        default: null,
      },
    },
    origin: {
      type: { type: String, enum: ORIGIN_TYPES, default: "manual" },
      runId: str,
      client: str,
      model: str,
      confidence: { type: Number, default: null },
      /** Classification values the server could not map to a key (kept for the reviewer). */
      unmapped: { type: Schema.Types.Mixed, default: null },
      notes: str,
    },
    /**
     * Re-check queue for collabs still missing dates or content (see lib/followUp.ts). `reason` is derived from
     * the period and `contentTba` on save and by the daily `followups` job; bookkeeping writes never bump `rev`.
     */
    followUp: {
      reason: { type: String, enum: [...FOLLOW_UP_REASONS, null], default: null },
      nextCheckAt: { type: Date, default: null },
      lastCheckedAt: { type: Date, default: null },
      /** When the current reason was first queued (escalation counts from here). */
      since: { type: Date, default: null },
      /** Checks in a row that found nothing new. */
      unchanged: { type: Number, default: 0 },
      escalatedAt: { type: Date, default: null },
      /** Pending change found for a collab under review or published: { changes, sources, note, rev, by, at }. */
      proposal: { type: Schema.Types.Mixed, default: null },
      /**
       * Changes a re-check made to a draft that an admin has not acknowledged yet:
       * { before, changes, sources, note, rev, by, at }. `before` holds the values from before the first of them.
       */
      applied: { type: Schema.Types.Mixed, default: null },
    },
    rev: { type: Number, default: 1 },
    searchTokens: { type: [String], default: [], select: false },
  },
  { timestamps: true, collection: "collabs", minimize: false },
);

collabSchema.index({ slug: 1 }, { unique: true });
collabSchema.index({ status: 1, "period.start": -1, _id: -1 });
collabSchema.index({ status: 1, "review.publishedAt": -1, _id: -1 });
collabSchema.index({ facetKeys: 1, "period.start": -1 });
collabSchema.index({ "parties.propertyId": 1, "period.start": -1 });
collabSchema.index({ "companies.companyId": 1 });
collabSchema.index({ searchTokens: 1 });
collabSchema.index({ "sources.url": 1 });
collabSchema.index({ status: 1, updatedAt: -1, _id: -1 });
collabSchema.index({ "origin.runId": 1, createdAt: -1 });
collabSchema.index({ "followUp.nextCheckAt": 1 }, { partialFilterExpression: { "followUp.reason": { $type: "string" } } });
collabSchema.index({ "followUp.applied.at": -1 }, { partialFilterExpression: { "followUp.applied": { $type: "object" } } });

export type CollabFields = InferSchemaType<typeof collabSchema>;
export type CollabDoc = HydratedDocument<CollabFields>;

export function collabSearchTokens(doc: Pick<CollabFields, "i18n" | "parties" | "companies">): string[] {
  return indexTokens(
    doc.i18n?.ko?.title,
    doc.i18n?.en?.title,
    doc.i18n?.ko?.summary,
    doc.i18n?.en?.summary,
    ...doc.parties.flatMap((p) => [p.name?.ko, p.name?.en]),
    ...doc.companies.flatMap((c) => [c.name?.ko, c.name?.en]),
  );
}

/**
 * Before validation: check every taxonomy key against `taxonomy_terms`,
 * then derive `facetKeys` (keys + all ancestors + partner kinds),
 * `searchTokens` and `period.until`.
 */
collabSchema.pre("validate", async function () {
  const terms = await taxonomy();
  const fields = [
    ["category", "category", this.category ? [this.category] : []],
    ["regions", "region", this.regions],
    ["platforms", "platform", this.platforms],
    ["collabTypes", "collab_type", this.collabTypes],
    ["parties", "partner_category", this.parties.map((p) => p.kind).filter((k): k is string => !!k)],
  ] as const;
  for (const [path, tax, keys] of fields) {
    const checkDeprecated = this.isNew || this.isModified(path);
    for (const key of keys) {
      const problem = terms.problemWith(key, tax, { allowDeprecated: !checkDeprecated });
      if (problem) this.invalidate(path, `${key}: ${problem}`, key);
    }
  }

  const facetSources = [
    ...(this.category ? [this.category] : []),
    ...this.regions,
    ...this.platforms,
    ...this.collabTypes,
    ...this.parties.filter((p) => p.role === "partner" && p.kind).map((p) => p.kind!),
  ];
  this.facetKeys = terms.expand(facetSources);
  this.searchTokens = collabSearchTokens(this);
  const p = this.period;
  this.set(
    "period.until",
    untilOfPeriod({
      start: p?.start ?? null,
      end: p?.end ?? null,
      precision: (p?.precision ?? "unknown") as Precision,
      endKind: p?.endKind ?? "fixed",
      expectedEnd: p?.expectedEnd ?? null,
      expectedPrecision: (p?.expectedPrecision ?? null) as "day" | "month" | null,
    }),
  );

  const subject = { status: this.status, period: this.period, contentTba: this.contentTba };
  if (followUpReasonOf(subject) !== (this.followUp?.reason ?? null)) {
    for (const [k, v] of Object.entries(followUpReset(subject))) this.set(`followUp.${k}`, v);
  }
});

collabSchema.pre("save", function () {
  if (!this.isNew && this.isModified()) this.rev = (this.rev ?? 0) + 1;
});

export const Collab = model("Collab", collabSchema);
