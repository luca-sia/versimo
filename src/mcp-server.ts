import { clientLabel } from './change.js';
import { COMMANDS, findCommand, inputSchema, runCommand, type CommandContext, type CommandInput } from './commands.js';

export const MCP_PROTOCOL = '2025-06-18';
const PROTOCOLS = ['2024-11-05', '2025-03-26', MCP_PROTOCOL];

interface Request {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpServerOptions {
  /** The command context for the connected MCP client, named like `Claude-CLI-ab12cd`. */
  connect(client: string): CommandContext;
  /** A short id that tells two sessions of the same client apart. */
  sessionId: string;
  version: string;
}

export interface McpServer {
  /** Answers one JSON-RPC message, or null for a notification. */
  handle(message: unknown): Promise<object | null>;
}

const isPlainObject = (v: unknown): v is CommandInput => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const reply = (id: Request['id'], result: object) => ({ jsonrpc: '2.0', id: id ?? null, result });
export const rpcError = (id: Request['id'], code: number, message: string) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});

export function createMcpServer(options: McpServerOptions): McpServer {
  let clientName: string | undefined;
  let context: CommandContext | undefined;
  const connected = () => (context ??= options.connect(clientLabel(clientName, options.sessionId)));

  async function call(params: Record<string, unknown>): Promise<object> {
    const name = String(params.name ?? '');
    const args = (params.arguments ?? {}) as CommandInput;
    try {
      const result = await runCommand(connected(), name, args);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
    }
  }

  return {
    async handle(message) {
      const req = (message ?? {}) as Request;
      if (typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
        return rpcError(req.id, -32600, 'Invalid request');
      }
      if (req.id === undefined) return null;
      const params = req.params ?? {};
      switch (req.method) {
        case 'initialize': {
          const info = params.clientInfo as { name?: unknown } | undefined;
          clientName = typeof info?.name === 'string' ? info.name : undefined;
          context = undefined;
          const asked = String(params.protocolVersion ?? '');
          return reply(req.id, {
            protocolVersion: PROTOCOLS.includes(asked) ? asked : MCP_PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: { name: 'versimo', version: options.version },
          });
        }
        case 'ping':
          return reply(req.id, {});
        case 'tools/list':
          return reply(req.id, {
            tools: COMMANDS.map((c) => ({
              name: c.name,
              description: c.description,
              inputSchema: inputSchema(c),
              annotations: { readOnlyHint: !c.write },
            })),
          });
        case 'tools/call':
          if (!findCommand(String(params.name ?? ''))) return rpcError(req.id, -32602, `Unknown tool ${String(params.name)}`);
          if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
            return rpcError(req.id, -32602, 'arguments must be an object');
          }
          return reply(req.id, await call(params));
        default:
          return rpcError(req.id, -32601, `Unknown method ${req.method}`);
      }
    },
  };
}
