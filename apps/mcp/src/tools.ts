import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  COLLAB_STATUSES,
  CollabPatch,
  CompanyInput,
  CompanyPatch,
  FOLLOW_UP_VIEWS,
  FollowUpReport,
  IngestCandidate,
  IsoDate,
  MAX_CANDIDATES_PER_CALL,
  ORIGIN_TYPES,
  PropertyInput,
  PropertyPatch,
  TRANSITION_ACTIONS,
} from "@gamecollabs/schema";
import { ApiError, type AdminCollab, type AdminEntity, type ApiClient, type TaxonomyNode } from "./apiClient.js";
import { logger } from "./logger.js";

const INSTRUCTIONS = `Game × IP collab tracker (public sources, human-reviewed).
Workflow: call get_taxonomy once, research collabs announced in the requested window,
check each with search_collabs and find_entity, then submit only new ones with
submit_collab_candidates (max ${MAX_CANDIDATES_PER_CALL} per call). Submissions are stored as drafts
and published only after a person reviews them. Every candidate needs a title and a summary
in both Korean and English, and at least one public source URL; never invent dates or
details that the source does not state. When the start date has not been announced, leave
period.start out: the candidate is still stored as a draft for review. When the source names only a month, a
quarter or a season ("July 2027", "Q3 2027", "summer 2027"), that is the start: give its first month as period.start
(2027-07), never as expectedStart. Only a wider window ("early 2027", "first half of 2027", "September to December 2027")
goes in period.expectedStart as its first month (2027-01, 2027-09), with start left out: it only schedules the re-checks
and the collab cannot be published until a start is set. When the announcement does
not say yet what the collab adds (items, skins, events), set contentTba: true so it is re-checked.
Always give game.names, partner.names and companies[].names (official Korean and English
names, plus the original-script name when it differs; for companies also country as ISO
alpha-2): if find_entity finds nothing, the server creates the game/IP/company from them so
the draft is linked; use the slug from find_entity when it does find one. Give every company its
role: developer (makes the game), publisher (publishes/operates it), licensor (owns the partner IP),
brand_partner (brand, food & beverage, retail), organizer (venue or event operator).
For offline collabs (cafés, pop-up stores, events, shop campaigns) add venues: the official venue
name in Korean and English, the address as officially written, and the venue page URL if any.
When the game or the partner posted an official YouTube video about the collab (trailer, PV,
announcement), add it to videos as { youtubeId: "<the YouTube link>" }; never a fan or re-upload video.

Follow-ups: collabs announced without dates (start not out, only the month known, end not announced)
or without their content (contentTba) are re-checked on a schedule. list_followups returns the ones due; look each up again (official site,
press release, patch notes, store page) and call report_followup once per collab: outcome "no_change"
when nothing new is public (the server schedules the next check from the collab's dates: more often near the start
and while it runs, less often far ahead), or "updated" with
the rev from list_followups, the changed period and/or i18n (plus contentTba: false once the content
is announced), and the source that states it. Drafts are
updated directly; for collabs under review or published the change waits for an admin. Only report what
a source states; an end date that a guide or community post guesses is not announced.
When a source says the collab ends on a condition instead of a date, report endKind "conditional" with
endCondition "sold_out" (sold while stocks last), "tied_event" (ends with another event whose date is not out,
e.g. the next update's maintenance) or "other", endNote stating the condition in Korean and English, and
expectedEnd (YYYY-MM or YYYY-MM-DD) only when the source gives an approximate end. A date that only covers
part of the collab (an early-bird deadline, one gacha) is not its end.`;

function json(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function failure(err: unknown): CallToolResult {
  const message =
    err instanceof ApiError ? `API error ${err.status}: ${JSON.stringify(err.body).slice(0, 1000)}` : err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text", text: message }] };
}

const flatten = (nodes: TaxonomyNode[], parent: string | null = null): { key: string; en: string; ko: string; parent: string | null }[] =>
  nodes.flatMap((n) => [{ key: n.key, en: n.labels.en, ko: n.labels.ko, parent }, ...flatten(n.children, n.key)]);

/** Run id shared by all submissions of the same KST day from this client. */
export function dailyRunId(client: string, now = new Date()): string {
  return `${client}-${new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10)}`;
}

const ADMIN_INSTRUCTIONS = `${INSTRUCTIONS}

Admin tools (editing the live tracker): list_collabs / get_collab to read drafts and published
collabs (by id or slug); update_collab to fix fields (pass the rev from get_collab; each top-level
field you send replaces the stored one, so send complete i18n / sources / parties / companies
arrays); transition_collab to submit, publish, reject (reason required), archive or reopen;
find_entity, list_entities, create_entity, update_entity and merge_entities for games/IPs/companies
(list_entities with missing: "country", "official_url", "image" or "original_name" finds the entries
to fill in; set only what the official site or another public source states). Every change
is recorded in the collab history (collab_history) and can be undone by editing again. Only change
what a public source supports, and publish only complete collabs (ko/en text, linked parties,
category, start date, sources).
followup_queue shows re-check proposals (changes found for collabs under review or published) and
escalated collabs (no news after many checks: set the dates, endKind "permanent" or "conditional", or archive);
resolve_followup applies a proposal (rev required, same rules as update_collab) or dismisses it.`;

/** Stored ISO instant as `YYYY-MM` for month precision, else `YYYY-MM-DD`. */
function dateOf(iso: string | null | undefined, precision: string | null | undefined) {
  return iso ? iso.slice(0, precision === "month" ? 7 : 10) : null;
}

/** Compact row for lists: enough to pick what to open with get_collab. */
function row(c: AdminCollab) {
  return {
    id: c.id,
    slug: c.slug,
    status: c.status,
    rev: c.rev,
    title: { ko: c.i18n?.ko?.title, en: c.i18n?.en?.title },
    start: dateOf(c.period?.start, c.period?.precision),
    end: dateOf(c.period?.end, c.period?.precision),
    ...(!c.period?.start && c.period?.expectedStart ? { expectedStart: dateOf(c.period.expectedStart, c.period.expectedStartPrecision) } : {}),
    endKind: c.period?.endKind,
    ...(c.period?.endKind === "conditional" ? { endCondition: c.period?.endCondition ?? null } : {}),
    parties: c.parties?.map((p) => ({ role: p.role, slug: p.slug, linked: !!p.propertyId, name: p.name?.en ?? p.name?.ko ?? null })),
    sources: c.sources?.length ?? 0,
    origin: c.origin?.type,
    duplicateCount: c.duplicateCount ?? 0,
    updatedAt: c.updatedAt,
  };
}

type CompanyRef = { slug?: string | null; role?: string; name?: { ko?: string | null; en?: string | null } | null };
type SourceRef = { type?: string; isPrimary?: boolean };

/**
 * Row plus the fields an audit checks without opening each collab: classification, companies and
 * their roles, both names of every party, source types and whether content is still TBA.
 * Summaries are left out to keep a full page small; open those with get_collab.
 */
function detailRow(c: AdminCollab) {
  const companies = (c.companies as CompanyRef[] | undefined) ?? [];
  const sources = (c.sources as SourceRef[] | undefined) ?? [];
  return {
    ...row(c),
    parties: c.parties?.map((p) => ({ role: p.role, slug: p.slug, linked: !!p.propertyId, name: { ko: p.name?.ko ?? null, en: p.name?.en ?? null } })),
    category: (c.category as string | null | undefined) ?? null,
    regions: (c.regions as string[] | undefined) ?? [],
    platforms: (c.platforms as string[] | undefined) ?? [],
    collabTypes: (c.collabTypes as string[] | undefined) ?? [],
    companies: companies.map((co) => ({ slug: co.slug ?? null, role: co.role ?? null, name: co.name?.en ?? co.name?.ko ?? null })),
    contentTba: !!c.contentTba,
    sourceTypes: sources.map((s) => (s.isPrimary ? `${s.type ?? "press"}*` : (s.type ?? "press"))),
    venues: Array.isArray(c.venues) ? c.venues.length : 0,
    videos: Array.isArray(c.videos) ? c.videos.length : 0,
    hasCover: !!c.cover,
  };
}

/**
 * True when the creation notes say the end was not announced. Used to find collabs whose `end` was
 * filled anyway (an estimate, or the date of only part of the collab).
 */
const END_UNANNOUNCED = [
  /\bno (?:[\w-]+ ){0,3}end(?: date)?\b/i,
  /\bend(?: date)? (?:was |is |has )?(?:not |un)(?:yet )?(?:announced|confirmed|stated|specified|set|published|disclosed)\b/i,
  /\bwithout (?:an? )?end date\b/i,
  /\bend date (?:is )?(?:unknown|tba|tbd)\b/i,
  /종료(?:일|\s?시점)?[^.。\n]{0,20}(?:미발표|미정|미확인|미공개|확인되지 않|발표되지 않|공개되지 않|확정되지 않)/,
];
export function notesSayEndUnannounced(notes: string | null | undefined): boolean {
  return !!notes && END_UNANNOUNCED.some((re) => re.test(notes));
}

/** Builds a fresh MCP server (stateless transport: one per request). `admin` adds the editing tools. */
export function createMcpServer(api: ApiClient, opts: { admin?: boolean } = {}): McpServer {
  const admin = !!opts.admin && api.hasAdmin;
  const server = new McpServer(
    { name: admin ? "gamecollabs-admin" : "gamecollabs-ingest", version: "1.2.0" },
    { instructions: admin ? ADMIN_INSTRUCTIONS : INSTRUCTIONS },
  );

  /** Every tool call is logged (tool, account, duration, outcome). */
  const logged = async (tool: string, args: unknown, ctx: ServerContext, fn: () => Promise<CallToolResult>): Promise<CallToolResult> => {
    const started = Date.now();
    const result = await fn().catch(failure);
    logger.info(
      {
        tool,
        user: ctx.http?.authInfo?.extra?.login,
        clientId: ctx.http?.authInfo?.clientId,
        ms: Date.now() - started,
        error: !!result.isError,
        args: JSON.stringify(args ?? {}).slice(0, 500),
      },
      "tool call",
    );
    return result;
  };

  server.registerTool(
    "get_taxonomy",
    {
      title: "Get taxonomy keys",
      description: "Returns every classification key (category, partner_category, region, platform, collab_type) with Korean/English labels. Use these keys or labels in submissions.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (ctx) =>
      logged("get_taxonomy", {}, ctx, async () => {
        const tree = await api.taxonomy();
        return json(Object.fromEntries(Object.entries(tree).map(([tax, nodes]) => [tax, flatten(nodes)])));
      }),
  );

  server.registerTool(
    "search_collabs",
    {
      title: "Search existing collabs",
      description: "Finds collabs already in the tracker (drafts included) by title or game/IP name and start-date range, to avoid duplicate submissions.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).describe("Title, game name or IP name"),
        from: IsoDate.optional().describe("Earliest start date, YYYY-MM-DD"),
        to: IsoDate.optional().describe("Latest start date, YYYY-MM-DD"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args, ctx) =>
      logged("search_collabs", args, ctx, async () => json(await api.lookupCollabs({ q: args.query, from: args.from, to: args.to, limit: 20 }))),
  );

  server.registerTool(
    "find_entity",
    {
      title: "Find a game, IP or company",
      description: "Looks up games/IPs (properties) and companies by name or alias, returning their canonical slug and names. Use the slug in submissions so names stay consistent.",
      inputSchema: z.object({ name: z.string().trim().min(1).max(200) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args, ctx) => logged("find_entity", args, ctx, async () => json(await api.lookupEntities(args.name))),
  );

  server.registerTool(
    "submit_collab_candidates",
    {
      title: "Submit collab candidates",
      description: `Submits up to ${MAX_CANDIDATES_PER_CALL} newly found collabs. The server re-validates everything (schema, source URL reachability, taxonomy mapping, duplicates) and stores accepted ones as drafts for human review; it never publishes. Resubmitting the same source URL does not create a second draft. Omit period.start when no start date has been announced (do not guess one); a stated month, quarter or season ("July 2027", "Q3 2027") is the start as YYYY-MM (period.start: "2027-07"); only a wider window ("early 2027", "first half of 2027") goes in period.expectedStart as its first month; set contentTba: true when what the collab adds is not announced yet. Give game.names / partner.names / companies[].names ({ ko, en, original? }) so a game, IP or company that is not in the tracker yet is created and linked. Returns created / duplicate / rejected per candidate with reasons.`,
      inputSchema: z.object({ candidates: z.array(IngestCandidate).min(1).max(MAX_CANDIDATES_PER_CALL) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args, ctx) =>
      logged("submit_collab_candidates", { count: args.candidates.length }, ctx, async () =>
        json(await api.submitCandidates({ runId: dailyRunId("chatgpt-mcp"), client: "chatgpt-mcp", candidates: args.candidates })),
      ),
  );

  server.registerTool(
    "list_followups",
    {
      title: "List collabs due for a re-check",
      description:
        "Collabs whose dates or content were not fully announced and whose next check is due, most urgent first (published before drafts, running and soonest-starting first): reason start_tba (start date not out), month_only (only the month known), end_tba (end not announced), end_missing, end_tied (ends with another event whose date is not out yet), or content_tba (dates known, content not announced). Each row has id, rev, titles, summary, parties, current period (with expectedStart, the rough start window, when the start is not out), contentTba and source URLs; when contentTba is true, look for the content too, whatever the reason.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args, ctx) => logged("list_followups", args, ctx, async () => json(await api.dueFollowUps(args.limit))),
  );

  server.registerTool(
    "report_followup",
    {
      title: "Report a collab re-check",
      description:
        'Records the result of re-checking one collab from list_followups. outcome "no_change": nothing new is public (schedules the next check). outcome "updated": pass rev (from list_followups), changes.period (complete period: start, end, endKind fixed|permanent|tba|conditional; conditional needs endCondition sold_out|tied_event|other, plus endNote {ko,en} and expectedEnd when stated; a stated month, quarter or season is the start as YYYY-MM; without start, expectedStart only when a wider window is stated; YYYY-MM-DD or YYYY-MM) and/or changes.i18n (whole ko and en title/summary) and/or changes.contentTba (false once the content is announced; send it with the i18n that describes it), and the sources stating it (added to the stored ones). Drafts are updated at once; collabs under review or published get a proposal that an admin applies or dismisses.',
      inputSchema: z.object({ id_or_slug: z.string().trim().min(1).max(200).describe("id or slug from list_followups"), report: FollowUpReport }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args, ctx) => logged("report_followup", args, ctx, async () => json(await api.reportFollowUp(args.id_or_slug, args.report))),
  );

  if (admin) registerAdminTools(server, api, logged);
  return server;
}

type Logged = (tool: string, args: unknown, ctx: ServerContext, fn: () => Promise<CallToolResult>) => Promise<CallToolResult>;

const IdOrSlug = z.string().trim().min(1).max(200).describe("Collab id (24 hex) or slug");
const Kind = z.enum(["property", "company"]).describe("property = game/IP, company = company");

/** Fields `list_entities` can filter on by absence, and the entity kind each belongs to (null: both). */
const ENTITY_GAP_KIND = { country: "company", official_url: "property", image: "property", original_name: null } as const;
const ENTITY_GAPS = Object.keys(ENTITY_GAP_KIND) as [keyof typeof ENTITY_GAP_KIND, ...(keyof typeof ENTITY_GAP_KIND)[]];

function isMissing(e: AdminEntity, gap: keyof typeof ENTITY_GAP_KIND): boolean {
  if (gap === "country") return !e.country;
  if (gap === "official_url") return !e.officialUrl;
  if (gap === "image") return !e.image?.url;
  return !e.names?.original;
}

/** Compact entity row: what update_entity needs plus the fields worth checking. */
function entityRow(e: AdminEntity) {
  return {
    id: e.id,
    slug: e.slug,
    names: e.names,
    aliases: e.aliases,
    collabCount: e.collabCount,
    ...(e.country !== undefined ? { country: e.country } : {}),
    ...(e.kind !== undefined ? { kind: e.kind?.key ?? null } : {}),
    ...(e.officialUrl !== undefined ? { officialUrl: e.officialUrl } : {}),
    ...(e.image !== undefined ? { image: e.image?.url ?? null } : {}),
    ...(e.featuredOrder !== undefined ? { featuredOrder: e.featuredOrder } : {}),
  };
}
const EntityId = z.string().regex(/^[a-f0-9]{24}$/).describe("Entity id from find_entity");

function registerAdminTools(server: McpServer, api: ApiClient, logged: Logged) {
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  server.registerTool(
    "list_collabs",
    {
      title: "List collabs (admin)",
      description:
        "Lists collabs of any status, newest change first: drafts waiting for review, published ones, etc. Returns { items, nextCursor, counts }: compact rows (id, slug, status, rev, titles, dates, parties, duplicate count), the cursor for the next page (null on the last page) and the number of collabs per status. To go through every collab, call again with cursor: nextCursor until it is null; pages follow the last change, so an edit made while paging moves that collab to the front.",
      inputSchema: z.object({
        status: z.array(z.enum(COLLAB_STATUSES)).optional().describe("Default: draft and in_review"),
        origin: z.array(z.enum(ORIGIN_TYPES)).optional(),
        query: z.string().trim().max(100).optional().describe("Search in titles and names"),
        from: IsoDate.optional().describe("Earliest start date, YYYY-MM-DD"),
        to: IsoDate.optional().describe("Latest start date, YYYY-MM-DD"),
        cursor: z.string().max(200).optional().describe("nextCursor from the previous page"),
        // Clients holding an older copy of this schema send unknown arguments as strings.
        detail: z
          .union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")])
          .default(false)
          .describe(
            "Add the fields an audit checks: category, regions, platforms, collabTypes, companies with roles, ko and en names of each party, contentTba, sourceTypes (* marks the primary source), venue and video counts and whether a cover is set. Summaries are not included; use get_collab for those.",
          ),
        limit: z.number().int().min(1).max(100).default(50),
        audit: z
          .enum(["end_unannounced"])
          .optional()
          .describe(
            'Scan every page server-side and return only the collabs that match: "end_unannounced" = endKind fixed with an end date, but the creation notes (origin.notes) say the end was not announced. Rows include the notes. cursor and limit are ignored.',
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args, ctx) =>
      logged("list_collabs", args, ctx, async () => {
        if (args.audit === "end_unannounced") {
          const matches: unknown[] = [];
          let cursor: string | undefined;
          let scanned = 0;
          do {
            const page = await api.listCollabs({
              status: (args.status ?? ["draft", "in_review"]).join(","),
              origin: args.origin?.join(","),
              q: args.query,
              from: args.from,
              to: args.to,
              cursor,
              limit: 100,
            });
            scanned += page.items.length;
            for (const c of page.items) {
              const notes = (c.origin as { notes?: string | null }).notes ?? null;
              if (c.period?.endKind === "fixed" && c.period.end && notesSayEndUnannounced(notes)) matches.push({ ...row(c), notes });
            }
            cursor = page.nextCursor ?? undefined;
          } while (cursor);
          return json({ audit: args.audit, scanned, matched: matches.length, items: matches });
        }
        const page = await api.listCollabs({
          status: (args.status ?? ["draft", "in_review"]).join(","),
          origin: args.origin?.join(","),
          q: args.query,
          from: args.from,
          to: args.to,
          cursor: args.cursor,
          limit: args.limit,
        });
        const items = args.detail ? page.items.map(detailRow) : page.items.map(row);
        return json({ items, nextCursor: page.nextCursor, counts: page.counts });
      }),
  );

  server.registerTool(
    "get_collab",
    {
      title: "Get a collab (admin)",
      description: "Full stored document of one collab (any status) with its current rev, plus duplicate candidates. Call this before update_collab or transition_collab.",
      inputSchema: z.object({ id_or_slug: IdOrSlug }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args, ctx) =>
      logged("get_collab", args, ctx, async () => {
        const [collab, duplicates] = await Promise.all([api.getCollab(args.id_or_slug), api.collabDuplicates(args.id_or_slug)]);
        return json({ collab, duplicates });
      }),
  );

  server.registerTool(
    "update_collab",
    {
      title: "Update a collab (admin)",
      description:
        "Changes fields of a collab. Each top-level field in `patch` replaces the stored value (send the whole i18n object with ko and en, the whole sources/parties/companies arrays). Parties link games/IPs with { propertyId, role: host|partner }. Dates: YYYY-MM-DD or YYYY-MM; period.endKind fixed|permanent|tba|conditional (conditional: no end date, endCondition sold_out|tied_event|other required, endNote {ko,en} and expectedEnd optional; a stated month, quarter or season is period.start as YYYY-MM; expectedStart (YYYY-MM or YYYY-MM-DD) only without start, the first month of a stated window wider than a quarter). `rev` must be the current rev from get_collab (a stale rev is refused).",
      inputSchema: z.object({ id_or_slug: IdOrSlug, rev: z.number().int().min(1), patch: CollabPatch }),
      annotations: { ...write, idempotentHint: true },
    },
    (args, ctx) => logged("update_collab", args, ctx, async () => json(row(await api.updateCollab(args.id_or_slug, args.rev, args.patch)))),
  );

  server.registerTool(
    "transition_collab",
    {
      title: "Change collab status (admin)",
      description: "submit (draft → in_review), publish (makes it public; it must be complete), reject (back to draft, reason required), archive (hide), reopen (archived → draft).",
      inputSchema: z.object({
        id_or_slug: IdOrSlug,
        action: z.enum(TRANSITION_ACTIONS),
        reason: z.string().trim().max(1000).optional(),
        rev: z.number().int().min(1).optional().describe("Current rev; refused if it changed meanwhile"),
      }),
      annotations: write,
    },
    (args, ctx) =>
      logged("transition_collab", args, ctx, async () =>
        json(row(await api.transitionCollab(args.id_or_slug, { action: args.action, ...(args.reason ? { reason: args.reason } : {}) }, args.rev))),
      ),
  );

  server.registerTool(
    "followup_queue",
    {
      title: "Re-check queue (admin)",
      description: "view proposals: changes a re-check found for collabs under review or published, waiting for a decision. view applied: changes a re-check already made to drafts that no admin has acknowledged yet (with the values before them). view escalated: collabs with no news after many checks. view due: what list_followups returns. view queued: every collab still being re-checked, by next check date.",
      inputSchema: z.object({ view: z.enum(FOLLOW_UP_VIEWS).default("proposals"), limit: z.number().int().min(1).max(50).default(20) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args, ctx) => logged("followup_queue", args, ctx, async () => json(await api.followUpQueue(args.view, args.limit))),
  );

  server.registerTool(
    "resolve_followup",
    {
      title: "Apply or dismiss a re-check proposal (admin)",
      description: "apply: makes the proposed period/text change and adds its sources, like update_collab (rev required, published collabs must stay complete). dismiss: drops the proposal and resumes checking.",
      inputSchema: z.object({ id_or_slug: IdOrSlug, action: z.enum(["apply", "dismiss"]), rev: z.number().int().min(1).optional().describe("Current rev, required to apply") }),
      annotations: write,
    },
    (args, ctx) => logged("resolve_followup", args, ctx, async () => json(row(await api.resolveFollowUp(args.id_or_slug, args.action, args.rev)))),
  );

  server.registerTool(
    "collab_history",
    {
      title: "Collab change history (admin)",
      description: "Revisions of a collab (who changed what, newest first). Use it to review or undo a change.",
      inputSchema: z.object({ id_or_slug: IdOrSlug }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args, ctx) => logged("collab_history", args, ctx, async () => json(await api.collabRevisions(args.id_or_slug))),
  );

  server.registerTool(
    "mirror_cover",
    {
      title: "Mirror a collab cover (admin)",
      description: "Copies the collab's cover image (cover.originalUrl, set with update_collab) to the tracker's own storage so it keeps working if the source removes it.",
      inputSchema: z.object({ id_or_slug: IdOrSlug }),
      annotations: { ...write, idempotentHint: true },
    },
    (args, ctx) => logged("mirror_cover", args, ctx, async () => json(await api.mirrorCover(args.id_or_slug))),
  );

  server.registerTool(
    "list_entities",
    {
      title: "List games/IPs or companies (admin)",
      description:
        "Lists every property (game/IP) or company, most collabs first, with id, slug, names, aliases and collab count; companies also carry country, properties their kind (partner_category), officialUrl, image and home placement. `missing` keeps only entries without that field (country: companies only; official_url, image: properties only; original_name: both), e.g. to fill them in with update_entity.",
      inputSchema: z.object({
        kind: Kind,
        missing: z.enum(ENTITY_GAPS).optional(),
        partner_category: z.string().regex(/^partner_category\.[a-z0-9_]+$/).optional().describe("Properties only: keep this kind, e.g. partner_category.anime"),
        offset: z.number().int().min(0).max(1000).default(0),
        limit: z.number().int().min(1).max(500).default(200),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args, ctx) =>
      logged("list_entities", args, ctx, async () => {
        const gapKind = args.missing && ENTITY_GAP_KIND[args.missing];
        if (gapKind && gapKind !== args.kind) throw new Error(`missing "${args.missing}" only applies to kind "${gapKind}"`);
        if (args.partner_category && args.kind !== "property") throw new Error('partner_category only applies to kind "property"');
        const all = (await api.listEntities(args.kind)).filter(
          (e) => (!args.missing || isMissing(e, args.missing)) && (!args.partner_category || e.kind?.key === args.partner_category),
        );
        return json({ total: all.length, offset: args.offset, items: all.slice(args.offset, args.offset + args.limit).map(entityRow) });
      }),
  );

  server.registerTool(
    "create_entity",
    {
      title: "Create a game/IP or company (admin)",
      description: "Creates a property (game/IP: slug, kind = partner_category key, name {ko,en,original?}, aliases) or a company (slug, name, aliases, country). Check find_entity first to avoid duplicates.",
      inputSchema: z.object({ kind: Kind, data: z.union([PropertyInput, CompanyInput]) }),
      annotations: write,
    },
    (args, ctx) => logged("create_entity", args, ctx, async () => json(await api.createEntity(args.kind, args.data))),
  );

  server.registerTool(
    "update_entity",
    {
      title: "Update a game/IP or company (admin)",
      description: "Renames or edits a property or company (fields given replace stored ones). A slug change keeps the old slug as a redirect; collabs referencing it are updated.",
      // Strict, or the all-optional PropertyPatch matches a company patch first and strips `country`.
      inputSchema: z.object({ kind: Kind, id: EntityId, patch: z.union([PropertyPatch.strict(), CompanyPatch.strict()]) }),
      annotations: { ...write, idempotentHint: true },
    },
    (args, ctx) => logged("update_entity", args, ctx, async () => json(await api.updateEntity(args.kind, args.id, args.patch))),
  );

  server.registerTool(
    "merge_entities",
    {
      title: "Merge duplicate games/IPs or companies (admin)",
      description: "Merges `source_id` into `target_id`: collabs move to the target, the source's names become aliases and its slug redirects to the target. The source entry is deleted.",
      inputSchema: z.object({ kind: Kind, target_id: EntityId, source_id: EntityId }),
      annotations: { ...write, destructiveHint: true },
    },
    (args, ctx) => logged("merge_entities", args, ctx, async () => json(await api.mergeEntities(args.kind, args.target_id, args.source_id))),
  );
}
