import { discoveryMiddleware } from '@cubicecho/mcp-discovery';
import type { McpHostHandler } from '@cubicecho/mcp-host';
import express from 'express';
import type { ActualRepos } from './actual/index.ts';
import { createAuthMiddleware, isAuthEffective } from './auth.ts';
import type { Config } from './config.ts';
import { discoveryEndpoints } from './discovery/endpoints.ts';
import { errorMessage, HttpError } from './errors.ts';
import { createMcpHandler } from './mcp/routes.ts';
import { SERVER_VERSION } from './version.ts';

export interface AppDeps {
  repos: ActualRepos;
  config: Config;
}

/** The Express app, and the MCP door it mounts, which is closed once on shutdown. */
export interface BuiltApp {
  app: express.Express;
  mcp: McpHostHandler;
}

/**
 * Builds the Express app: the public discovery documents and status probe, then `/mcp` behind bearer auth.
 *
 * @param deps - The repos the tools read and write, and the config.
 * @returns The app, separate from `listen()` so tests can drive it with supertest, and its MCP door.
 */
export function buildApp(deps: AppDeps): BuiltApp {
  const { repos, config } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const auth = createAuthMiddleware(() => ({ enabled: isAuthEffective(config), token: config.authToken }));

  // Public by design, so ahead of the auth guard: the AI Catalog and the Server Card for /mcp.
  app.use(discoveryMiddleware(() => discoveryEndpoints(config)));

  // Unauthenticated liveness probe — reports nothing about the budget itself.
  app.get('/api/status', (_req, res) => {
    res.json({ name: 'mcp-actual', version: SERVER_VERSION, serverUrl: config.serverUrl });
  });

  // `all`, not `post`: a 2025-era client also sends GET and DELETE, and gets a 405 from the door.
  const mcp = createMcpHandler({ repos, enableWrites: config.enableWrites });
  app.all('/mcp', auth, mcp);

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(((err, _req, res, _next) => {
    // body-parser rejections (malformed JSON, oversized body) carry their own
    // `status`; without honouring it every one became a 500 with a stack trace,
    // reachable pre-auth by anyone who can POST a broken body.
    const status = err instanceof HttpError ? err.status : statusOf(err);
    if (status >= 500) {
      console.error(err);
    }
    res.status(status).json({ error: errorMessage(err) });
  }) satisfies express.ErrorRequestHandler);

  return { app, mcp };
}

/** A framework error's own HTTP status, when it declares one; 500 otherwise. */
function statusOf(err: unknown): number {
  const status =
    (err as { status?: unknown; statusCode?: unknown } | null)?.status ??
    (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 600 ? status : 500;
}
