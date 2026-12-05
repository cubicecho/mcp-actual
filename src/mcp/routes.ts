import { createMcpHttpHandler, type McpHostHandler } from '@cubicecho/mcp-host';
import type { ActualRepos } from '../actual/index.ts';
import { errorChainMessage } from '../errors.ts';
import { createActualServer } from './server.ts';

export interface McpHandlerDeps {
  repos: ActualRepos;
  enableWrites: boolean;
}

/**
 * The streamable-HTTP MCP door for `/mcp`. Both protocol eras are served on
 * the one URL with no sessions: nothing here is session-scoped, since the
 * budget state lives behind the shared repos' client. Close it once, on
 * shutdown, before the client the tools use.
 *
 * @param deps - The repos the tools use, and the write gate.
 * @returns The handler to mount with `app.all`.
 */
export function createMcpHandler(deps: McpHandlerDeps): McpHostHandler {
  return createMcpHttpHandler(createActualServer(deps), {}, (err) =>
    console.error(`MCP request failed: ${errorChainMessage(err)}`),
  );
}
