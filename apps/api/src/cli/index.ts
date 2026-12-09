import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { config } from "../config.js";
import { connectDb, disconnectDb } from "../db.js";
import { generateToken, hashToken } from "../auth/principal.js";
import { ROLES, User, type Role } from "../models/support.js";
import { TaxonomyTerm } from "../models/taxonomyTerm.js";
import { seedTaxonomy } from "../seed/run.js";
import { JOBS, runJob } from "../jobs/index.js";
import { migrateMdx } from "./migrate.js";
import { flagContentTba } from "./contentTba.js";
import { fixPublishedAt } from "./publishedAt.js";
import { backfillVariants } from "../services/media.js";
import { Collab } from "../models/collab.js";
import { Company, Property } from "../models/entities.js";
import { IngestRun, Revision, Submission } from "../models/support.js";
import { Changelog } from "../models/changelog.js";
import { Bookmark, Follow, Member } from "../models/member.js";

const HELP = `Usage: pnpm --filter @gamecollabs/api cli <command> [options]

Commands:
  sync-indexes                         Create/update MongoDB indexes from the models
  seed-taxonomy [--update]             Insert the initial taxonomy (--update overwrites labels/legacy values)
  create-user --github <login> --role <admin|editor> [--name <name>]
  create-token --name <name> --role <agent|ingest|admin>   Prints a new API token once (admin: for the MCP admin tools)
  revoke-token --name <name>
  set-member --discord <id> --active <true|false>
                                       Disable a Discord member (sign-in and open sessions stop working) or enable again
  migrate-mdx --dir <content/collab-tracker> [--dry-run] [--allow-unmapped]
              [--fields fields.json] [--mapping mapping.json] [--entity-map entities.json] [--report report.json]
              [--image-base-url https://<old blog domain>] [--update-names]
  flag-content-tba [--apply] [--slugs a,b]
                                       List active collabs whose summary says the content is still to come;
                                       --apply sets contentTba on them (or only on --slugs) and queues a re-check
  fix-published-at [--apply]           List collabs whose publication date is in the future (old migrations
                                       copied the start date); --apply moves it to when they were created
  media-variants                       Make the missing narrow copies (srcset variants) of uploaded covers.
                                       Run once after deploying, before turning on MEDIA_VARIANTS in the frontend
  job <name>                           Run a periodic job now (${Object.keys(JOBS).join(", ")})
`;

async function readJson<T>(path: string | undefined): Promise<T | undefined> {
  return path ? (JSON.parse(await readFile(path, "utf8")) as T) : undefined;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      github: { type: "string" },
      discord: { type: "string" },
      active: { type: "string" },
      role: { type: "string" },
      name: { type: "string" },
      update: { type: "boolean", default: false },
      dir: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "allow-unmapped": { type: "boolean", default: false },
      fields: { type: "string" },
      mapping: { type: "string" },
      "entity-map": { type: "string" },
      report: { type: "string" },
      "image-base-url": { type: "string" },
      "update-names": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      slugs: { type: "string" },
    },
  });
  if (!command || command === "help") {
    console.log(HELP);
    return;
  }

  await connectDb(config().MONGODB_URI);
  try {
    switch (command) {
      case "sync-indexes": {
        for (const model of [Collab, Property, Company, TaxonomyTerm, User, Revision, Submission, IngestRun, Changelog, Member, Bookmark, Follow]) await model.syncIndexes();
        console.log("indexes synced");
        break;
      }
      case "seed-taxonomy":
        console.log(await seedTaxonomy(values.update));
        break;
      case "create-user": {
        const role = values.role as Role;
        if (!values.github || !["admin", "editor"].includes(role)) throw new Error("--github and --role admin|editor are required");
        const user = await User.findOneAndUpdate(
          { githubLogin: values.github.toLowerCase() },
          { kind: "human", githubLogin: values.github.toLowerCase(), name: values.name ?? values.github, role, active: true },
          { upsert: true, returnDocument: "after" },
        );
        console.log(`user ${user.githubLogin} (${user.role}) ready`);
        break;
      }
      case "create-token": {
        const role = values.role as Role;
        if (!values.name || !["agent", "ingest", "admin"].includes(role) || !ROLES.includes(role)) throw new Error("--name and --role agent|ingest|admin are required");
        if (await User.exists({ kind: "token", name: values.name, active: true })) throw new Error(`active token ${values.name} exists; revoke it first`);
        const token = generateToken();
        await User.create({ kind: "token", name: values.name, role, tokenHash: hashToken(token), tokenPrefix: token.slice(0, 10) });
        console.log(`token for ${values.name} (${role}) — shown once:\n${token}`);
        break;
      }
      case "revoke-token": {
        const res = await User.updateMany({ kind: "token", name: values.name, active: true }, { active: false, $unset: { tokenHash: 1 } });
        console.log(`revoked ${res.modifiedCount} token(s)`);
        break;
      }
      case "set-member": {
        if (!values.discord || !["true", "false"].includes(values.active ?? "")) throw new Error("--discord and --active true|false are required");
        const res = await Member.updateOne({ discordId: values.discord }, { active: values.active === "true" });
        console.log(res.matchedCount ? `member ${values.discord} active=${values.active}` : `no member with Discord id ${values.discord}`);
        break;
      }
      case "migrate-mdx": {
        if (!values.dir) throw new Error("--dir is required");
        const result = await migrateMdx({
          dir: values.dir,
          dryRun: values["dry-run"],
          allowUnmapped: values["allow-unmapped"],
          fields: await readJson(values.fields),
          mapping: await readJson(values.mapping),
          entityMap: await readJson(values["entity-map"]),
          reportPath: values.report,
          imageBaseUrl: values["image-base-url"],
          updateNames: values["update-names"],
        });
        console.log(JSON.stringify(result, null, 2));
        const missing = (result.reconciliation as { missing?: string[] } | null)?.missing?.length ?? 0;
        if (result.aborted || missing > 0) process.exitCode = 1;
        break;
      }
      case "flag-content-tba": {
        const slugs = values.slugs?.split(",").map((s) => s.trim()).filter(Boolean);
        console.log(JSON.stringify(await flagContentTba({ apply: values.apply, slugs }), null, 2));
        break;
      }
      case "fix-published-at":
        console.log(JSON.stringify(await fixPublishedAt({ apply: values.apply }), null, 2));
        break;
      case "media-variants":
        console.log(JSON.stringify(await backfillVariants(), null, 2));
        break;
      case "job": {
        const name = positionals[0];
        if (!name) throw new Error(`job name required: ${Object.keys(JOBS).join(", ")}`);
        console.log(JSON.stringify(await runJob(name), null, 2));
        break;
      }
      default:
        console.log(HELP);
        process.exitCode = 1;
    }
  } finally {
    await disconnectDb();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
