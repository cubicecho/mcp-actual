import { type CallToolResult, createMcpServer, type McpServer, type McpServerFactory } from '@cubicecho/mcp-host';
import { z } from 'zod';
import type { ActualRepos } from '../actual/index.ts';
import { errorChainMessage } from '../errors.ts';
import { SERVER_VERSION } from '../version.ts';
import { allPrompts } from './prompts.ts';
import type { ToolDefinition } from './tool.ts';
import { accountTools } from './tools/accounts.ts';
import { budgetTools } from './tools/budgets.ts';
import { contextTools } from './tools/context.ts';
import { payeeTools } from './tools/payees.ts';
import { ruleTools } from './tools/rules.ts';
import { transactionTools } from './tools/transactions.ts';

export interface ActualServerDeps {
  repos: ActualRepos;
  /** When false, mutating tools are not registered at all. */
  enableWrites: boolean;
}

/** Every tool this server can serve, before the write gate is applied. */
export function allTools(repos: ActualRepos, enableWrites = true): ToolDefinition[] {
  return [
    ...accountTools(repos),
    ...contextTools(repos),
    ...transactionTools(repos),
    ...payeeTools(repos),
    // `preview_rule_effects` is a read tool that can nonetheless insert a payee,
    // so it needs to know whether writing is permitted at all.
    ...ruleTools(repos, enableWrites),
    ...budgetTools(repos),
  ] as ToolDefinition[];
}

/** The tools actually served, given the write gate. */
export function enabledTools(repos: ActualRepos, enableWrites: boolean): ToolDefinition[] {
  const tools = allTools(repos, enableWrites);
  return enableWrites ? tools : tools.filter((tool) => !tool.write);
}

/**
 * Describe the MCP server exposing the Actual budget, once per process. The
 * tool and prompt list is fixed here, since the write gate is read at boot;
 * `register` only registers, so the per-request cost on HTTP stays small. The
 * expensive state (the open budget) lives behind the repos' shared client.
 *
 * @param deps - The repos the tools use, and the write gate.
 * @returns A factory for `createMcpHttpHandler` or `serveStdio`.
 */
export function createActualServer(deps: ActualServerDeps): McpServerFactory {
  const tools = enabledTools(deps.repos, deps.enableWrites).map((tool) => ({
    tool,
    // An empty schema still registers one that rejects a call carrying no
    // `arguments` at all, which is exactly how clients invoke no-arg tools —
    // so omit the schema entirely rather than declaring an empty one.
    inputSchema: Object.keys(tool.inputSchema).length > 0 ? z.object(tool.inputSchema) : undefined,
  }));
  // Prompts are not write-gated: they cannot change anything, and a read-only
  // server is where an agent most needs the workflow to tell it so. Each renders
  // against the gate instead of being withheld by it.
  const context = { enableWrites: deps.enableWrites };
  const prompts = allPrompts().map((prompt) => ({ prompt, argsSchema: z.object(prompt.argsSchema) }));

  return createMcpServer({
    name: 'mcp-actual',
    version: SERVER_VERSION,
    register: (server) => {
      for (const { tool, inputSchema } of tools) {
        registerActualTool(server, tool, inputSchema);
      }
      for (const { prompt, argsSchema } of prompts) {
        // Every argument is optional, so a bare `prompts/get` renders.
        server.registerPrompt(
          prompt.name,
          { title: prompt.title, description: prompt.description, argsSchema },
          (args: Record<string, string | undefined>) => ({
            messages: [
              { role: 'user' as const, content: { type: 'text' as const, text: prompt.build(args, context) } },
            ],
          }),
        );
      }
    },
  });
}

/**
 * Register one tool, with its annotations, on a fresh server instance.
 *
 * @param server - The instance to register on.
 * @param tool - The tool's definition.
 * @param inputSchema - Its input schema as an object, or `undefined` for a tool that takes no arguments.
 * @returns Nothing.
 */
function registerActualTool(
  server: McpServer,
  tool: ToolDefinition,
  inputSchema: z.ZodObject<ToolDefinition['inputSchema']> | undefined,
): void {
  const config = {
    title: tool.title,
    description: tool.description,
    annotations: {
      readOnlyHint: !tool.write,
      // Declared per tool, not derived from idempotency: MCP defines
      // destructive as "may overwrite or remove" versus "only adds", which
      // is orthogonal. `update_note` is idempotent and destructive;
      // `create_payee` is neither.
      destructiveHint: Boolean(tool.write) && Boolean(tool.destructive),
      idempotentHint: !tool.write || Boolean(tool.idempotent),
      // Every tool talks to an external Actual server.
      openWorldHint: true,
    },
  };
  if (inputSchema === undefined) {
    server.registerTool(tool.name, config, () => runTool(tool, {}));
    return;
  }
  server.registerTool(tool.name, { ...config, inputSchema }, (args: Record<string, unknown>) => runTool(tool, args));
}

/**
 * Run a tool and render its result as MCP content.
 *
 * @param tool - The tool to run.
 * @param args - Its validated arguments.
 * @returns The result as JSON text, or a tool error carrying the failure's cause chain.
 */
async function runTool(tool: ToolDefinition, args: Record<string, unknown>): Promise<CallToolResult> {
  try {
    const result = await tool.run(args);
    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    // Surface Actual/network failures as a readable tool error the agent
    // can act on, not a transport-level exception.
    return { content: [{ type: 'text' as const, text: errorChainMessage(err) }], isError: true };
  }
}
