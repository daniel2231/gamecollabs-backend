import { createHash } from "node:crypto";
import { Router } from "express";
import type { Types } from "mongoose";
import { rateLimit } from "express-rate-limit";
import { SubmissionInput } from "@gamecollabs/schema";
import { config } from "../config.js";
import { requireScope } from "../auth/principal.js";
import { HttpError, notFound, parse } from "../lib/errors.js";
import { normalizeUrl } from "../lib/url.js";
import { Collab } from "../models/collab.js";
import { Member } from "../models/member.js";
import { Submission } from "../models/support.js";

export const submissionsRouter: Router = Router();

/** The browser never calls the API; Next.js relays the visitor IP in X-Client-IP. */
const clientIp = (req: { get(name: string): string | undefined; ip?: string }) => req.get("x-client-ip") ?? req.ip ?? "unknown";

async function verifyTurnstile(token: string | undefined, ip: string): Promise<boolean> {
  const secret = config().TURNSTILE_SECRET;
  if (!secret) return true;
  if (!token) return false;
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: new URLSearchParams({ secret, response: token, remoteip: ip }),
    signal: AbortSignal.timeout(5000),
  });
  const body = (await res.json().catch(() => ({}))) as { success?: boolean };
  return !!body.success;
}

submissionsRouter.post(
  "/",
  requireScope("submissions:write"),
  rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => clientIp(req),
    handler: (_req, res) => res.status(429).json({ error: { code: "rate_limited", message: "too many submissions" } }),
  }),
  async (req, res) => {
    const input = parse(SubmissionInput, req.body);
    const ip = clientIp(req);
    if (!(await verifyTurnstile(input.turnstileToken, ip))) throw new HttpError(400, "bot_check_failed");
    const url = input.url ? normalizeUrl(input.url) : null;
    const note = input.note || null;
    let collabId: Types.ObjectId | null = null;
    if (input.kind === "correction") {
      const collab = await Collab.findOne({ slug: input.collab, status: "published" }, { _id: 1 }).lean();
      if (!collab) throw notFound("collab");
      collabId = collab._id;
    }
    // Feedback is members-only. The Next.js server sets member from its session; a member
    // that was blocked or deleted since signing in is refused like an expired session.
    let memberId: Types.ObjectId | null = null;
    if (input.kind === "feedback") {
      const member = await Member.findOne({ _id: input.member, active: true }, { _id: 1 }).lean();
      if (!member) throw new HttpError(403, "member_inactive", "feedback requires an active member");
      memberId = member._id;
    }
    const path = input.kind === "feedback" ? (input.path ?? null) : null;
    const category = input.kind === "feedback" ? (input.category ?? null) : null;
    // A repeated report that is still open is accepted silently instead of queued twice.
    const duplicateOf: Record<string, unknown> =
      input.kind === "tip"
        ? { kind: "tip", url }
        : input.kind === "correction"
          ? { kind: "correction", collabId, note }
          : { kind: "feedback", category, note, path, memberId };
    const existing = await Submission.findOne({ ...duplicateOf, status: "new" }, { _id: 1 }).lean();
    if (!existing) {
      await Submission.create({
        kind: input.kind,
        url,
        note,
        collabId,
        category,
        path,
        memberId,
        locale: input.locale ?? null,
        ipHash: createHash("sha256").update(`${ip}:${config().ADMIN_JWT_SECRET}`).digest("hex").slice(0, 32),
      });
    }
    res.status(202).json({ data: { accepted: true } });
  },
);
