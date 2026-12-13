import express, { type Express } from "express";
import { getOAuthProtectedResourceMetadataUrl, requireBearerAuth } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
// The authorization server half (/authorize, /token, /register) is not part of SDK v2; this is its frozen v1 copy.
import { mcpAuthRouter } from "@modelcontextprotocol/server-legacy/auth";
import type { Config } from "./config.js";
import { ApiClient } from "./apiClient.js";
import { createMcpServer } from "./tools.js";
import { GitHubOAuthProvider, SCOPE, type GitHubLogin } from "./oauth/provider.js";
import { logger } from "./logger.js";

export function createApp(cfg: Config, deps: { api?: ApiClient; githubLogin?: GitHubLogin } = {}): Express {
  const api = deps.api ?? new ApiClient(cfg);
  const provider = new GitHubOAuthProvider(cfg, deps.githubLogin);
  const publicUrl = new URL(cfg.PUBLIC_URL);
  const mcpUrl = new URL("/mcp", publicUrl);

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  // OAuth 2.1 endpoints: metadata, /authorize, /token, /register (+ protected resource metadata).
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl,
      resourceServerUrl: mcpUrl,
      scopesSupported: [SCOPE],
      resourceName: "Game Collab Tracker ingest",
    }),
  );
  app.get(provider.callbackPath, provider.githubCallback);

  const auth = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  // Stateless Streamable HTTP: the handler builds a fresh server per request and serves both
  // 2026-07-28 clients and 2025-era clients (stateless legacy fallback) from the same factory.
  const onerror = (err: Error) => logger.error({ err }, "mcp request failed");
  const handle = (admin: boolean) => {
    const node = toNodeHandler(createMcpHandler(() => createMcpServer(api, { admin }), { responseMode: "json", onerror }), { onerror });
    const handler: express.RequestHandler = (req, res) => void node(req, res, req.body);
    return handler;
  };
  const methodNotAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).set("allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  };

  // Ingest only (ChatGPT collector).
  app.post("/mcp", auth, express.json({ limit: "1mb" }), handle(false));
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  // Ingest + editing tools, for a separate connector. Same OAuth (same single GitHub account).
  if (cfg.ADMIN_API_KEY) {
    const adminUrl = new URL("/mcp/admin", publicUrl);
    const adminMetadataUrl = getOAuthProtectedResourceMetadataUrl(adminUrl);
    app.get(new URL(adminMetadataUrl).pathname, (_req, res) => {
      res.json({ resource: adminUrl.href, authorization_servers: [publicUrl.href], scopes_supported: [SCOPE], resource_name: "Game Collab Tracker admin" });
    });
    const adminAuth = requireBearerAuth({ verifier: provider, requiredScopes: [SCOPE], resourceMetadataUrl: adminMetadataUrl });
    app.post("/mcp/admin", adminAuth, express.json({ limit: "1mb" }), handle(true));
    app.get("/mcp/admin", methodNotAllowed);
    app.delete("/mcp/admin", methodNotAllowed);
  }

  return app;
}
