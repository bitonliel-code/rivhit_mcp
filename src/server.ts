/**
 * server.ts — HTTP entry point.
 *
 *   GET  /health → { ok: true }
 *   POST /mcp    → MCP over Streamable HTTP (stateless),
 *                  protected by  Authorization: Bearer <MCP_AUTH_TOKEN>
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './mcp.js';
import { configFromEnv, createRivhitClient, missingConfig } from './rivhitClient.js';

dotenv.config({ quiet: true });

const PORT = Number(process.env.PORT) || 3000;
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN?.trim() ?? '';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function rpcError(code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0', error: { code, message, ...(data !== undefined && { data }) }, id: null };
}

const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

/** Constant-time comparison (hashing first makes the lengths equal). */
const tokenMatches = (given: string): boolean => timingSafeEqual(sha256(given), sha256(MCP_AUTH_TOKEN));

function requireBearer(req: Request, res: Response, next: NextFunction): void {
  if (!MCP_AUTH_TOKEN) {
    // Fail closed: never serve /mcp unprotected.
    res
      .status(503)
      .json(rpcError(-32000, 'השרת אינו מוגדר: חסר משתנה הסביבה MCP_AUTH_TOKEN', { missing: ['MCP_AUTH_TOKEN'] }));
    return;
  }
  const match = /^Bearer\s+(.+)$/i.exec(req.get('authorization') ?? '');
  if (!match?.[1] || !tokenMatches(match[1].trim())) {
    res
      .status(401)
      .set('WWW-Authenticate', 'Bearer')
      .json(rpcError(-32001, 'Unauthorized: missing or invalid Bearer token'));
    return;
  }
  next();
}

// ─── App ─────────────────────────────────────────────────────────────────────

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/mcp', requireBearer, async (req, res) => {
  // Stateless: a fresh Rivhit client + MCP server for every request.
  // Multi-tenant later: resolve this caller's Rivhit token here, e.g.
  //   createRivhitClient({ ...configFromEnv(), apiToken: await tokenForCaller(req) })
  const rivhit = createRivhitClient(configFromEnv());
  const server = createMcpServer(rivhit);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp] request failed:', err);
    if (!res.headersSent) res.status(500).json(rpcError(-32603, 'Internal server error'));
  }
});

// Stateless server: no SSE stream to open and no session to delete.
const methodNotAllowed = (_req: Request, res: Response): void => {
  res.status(405).set('Allow', 'POST').json(rpcError(-32000, 'Method not allowed. Use POST /mcp.'));
};
app.get('/mcp', methodNotAllowed);
app.delete('/mcp', methodNotAllowed);

app.use((_req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
});

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  const type = (err as { type?: string } | null)?.type;
  if (type === 'entity.parse.failed') {
    res.status(400).json(rpcError(-32700, 'Parse error: request body is not valid JSON'));
    return;
  }
  if (type === 'entity.too.large') {
    res.status(413).json(rpcError(-32600, 'Request body too large'));
    return;
  }
  console.error('[http] unhandled error:', err);
  res.status(500).json(rpcError(-32603, 'Internal server error'));
});

// ─── Start ───────────────────────────────────────────────────────────────────

const httpServer = app.listen(PORT, (error) => {
  if (error) {
    console.error(`[server] cannot listen on port ${PORT}: ${error.message}`);
    process.exit(1);
  }
  const rivhitConfig = configFromEnv();
  console.log(`[server] rivhit-mcp listening on port ${PORT} (mode: ${rivhitConfig.useMock ? 'mock' : 'live'})`);

  if (!MCP_AUTH_TOKEN) {
    console.warn('[server] MCP_AUTH_TOKEN is not set: POST /mcp answers 503 until it is.');
  } else if (MCP_AUTH_TOKEN.length < 32) {
    console.warn('[server] MCP_AUTH_TOKEN is short; use at least 32 random characters.');
  }
  const missing = missingConfig(rivhitConfig);
  if (missing.length > 0) {
    console.warn(`[server] live mode but ${missing.join(', ')} not set: tool calls will return CONFIG_MISSING.`);
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[server] unhandled rejection:', reason);
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    console.log(`[server] ${signal} received, shutting down`);
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
