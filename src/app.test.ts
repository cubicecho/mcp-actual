import type { AddressInfo } from 'node:net';
import { BOTH_ERAS, type connectLatest } from '@cubicecho/mcp-host/testing';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { AccountBalances } from './actual/index.ts';
import { buildApp } from './app.ts';
import type { Config } from './config.ts';
import { stubRepos } from './mcp/test-repos.ts';

const BALANCES: AccountBalances = {
  accounts: [{ id: 'a1', name: 'Checking', amount: 1000, amountDecimal: 10, offBudget: false, closed: false }],
  onBudgetTotal: 1000,
  total: 1000,
};

const baseConfig: Config = {
  serverUrl: 'https://budget.example.com',
  password: 'hunter2',
  syncId: 'sync-id',
  dataDir: '/tmp/mcp-actual-test',
  port: 3000,
  authToken: null,
  enableWrites: true,
  timeoutMs: 120_000,
  keepAliveTimeoutMs: 75_000,
  lanAdvertise: false,
};

function app(config: Partial<Config> = {}) {
  return buildApp({
    repos: stubRepos({ accounts: { listWithBalances: async () => BALANCES } }),
    config: { ...baseConfig, ...config },
  }).app;
}

/** A minimal `tools/list` JSON-RPC request over streamable HTTP. */
const TOOLS_LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
const MCP_HEADERS = { Accept: 'application/json, text/event-stream' };

/**
 * Serve the full app, auth guard included, on a free port, and list its tools from a client pinned to one era.
 *
 * @param connectEra - The era's connector from `BOTH_ERAS`.
 * @param config - Fields to change from the base config.
 * @param headers - Headers on every MCP request, such as `Authorization`.
 * @returns The names of the tools the server advertises.
 */
async function listToolsOverHttp(
  connectEra: typeof connectLatest,
  config: Partial<Config> = {},
  headers: Record<string, string> = {},
): Promise<string[]> {
  const server = app(config).listen(0);
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const client = await connectEra({ fetch: (req) => fetch(req) }, { url: `http://127.0.0.1:${port}/mcp`, headers });
    try {
      const { tools } = await client.listTools();
      return tools.map((tool) => tool.name);
    } finally {
      await client.close();
    }
  } finally {
    server.close();
  }
}

describe.each(BOTH_ERAS)('/mcp over HTTP, %s era', (_era, connectEra) => {
  it('serves /mcp when no token is configured', async () => {
    expect(await listToolsOverHttp(connectEra)).toContain('list_accounts');
  });

  it('omits write tools over HTTP when the write gate is off', async () => {
    const names = await listToolsOverHttp(connectEra, { enableWrites: false });
    expect(names).toContain('list_accounts');
    expect(names).not.toContain('merge_payees');
  });

  it('accepts /mcp with the configured bearer token', async () => {
    const names = await listToolsOverHttp(connectEra, { authToken: 'secret' }, { Authorization: 'Bearer secret' });
    expect(names).toContain('list_accounts');
  });
});

describe('buildApp', () => {
  it('serves an unauthenticated status probe', async () => {
    const res = await request(app()).get('/api/status').expect(200);
    expect(res.body).toMatchObject({ name: 'mcp-actual', serverUrl: baseConfig.serverUrl });
  });

  it('rejects /mcp without the configured bearer token', async () => {
    await request(app({ authToken: 'secret' }))
      .post('/mcp')
      .set(MCP_HEADERS)
      .send(TOOLS_LIST)
      .expect(401);
  });

  it('serves /mcp with SECURE_LOCAL_NET set even when a token is configured', async () => {
    process.env.SECURE_LOCAL_NET = 'true';
    try {
      await request(app({ authToken: 'secret' }))
        .post('/mcp')
        .set(MCP_HEADERS)
        .send(TOOLS_LIST)
        .expect(200);
    } finally {
      delete process.env.SECURE_LOCAL_NET;
    }
  });
});
