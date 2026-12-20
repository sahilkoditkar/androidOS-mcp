// Phone relay: a remote MCP server that forwards tool calls to one Android phone.
//
//   Claude  --HTTPS /mcp (OAuth 2.1)-->  relay  <--WebSocket /device (device token)--  phone
//
// The relay keeps nothing on disk. OAuth client registrations and tokens are
// signed blobs, so they survive a restart; changing ADMIN_PASSWORD or
// DEVICE_TOKEN changes the signing key and signs everyone out.

import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const ACCESS_TOKEN_TTL = 60 * 60; // seconds
const REFRESH_TOKEN_TTL = 90 * 24 * 60 * 60;
const AUTH_CODE_TTL = 5 * 60;
const LOGIN_FORM_TTL = 10 * 60;
const COMMAND_TIMEOUT_MS = 15_000;
const MAX_FAILED_LOGINS_PER_HOUR = 30; // across all IPs

const b64u = buf => Buffer.from(buf).toString('base64url');
const sha256 = s => crypto.createHash('sha256').update(s).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));
const now = () => Math.floor(Date.now() / 1000);
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export function createRelay({ publicUrl, adminPassword, deviceToken, trustProxy = 1 }) {
  if (!adminPassword || adminPassword.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters');
  if (!deviceToken || deviceToken.length < 24) throw new Error('DEVICE_TOKEN must be at least 24 characters');
  const issuerUrl = new URL(publicUrl);
  const mcpUrl = new URL('/mcp', issuerUrl);
  const signingKey = crypto.createHmac('sha256', 'phone-relay-signing-key').update(`${adminPassword}\n${deviceToken}`).digest();

  // ---- signed blobs -------------------------------------------------------

  const mac = body => b64u(crypto.createHmac('sha256', signingKey).update(body).digest());
  const sign = payload => {
    const body = b64u(JSON.stringify(payload));
    return `${body}.${mac(body)}`;
  };
  /** Returns the payload if the signature is valid, the type matches and it has not expired. */
  const unsign = (blob, type) => {
    const [body, sig, extra] = String(blob).split('.');
    if (!body || !sig || extra !== undefined || !safeEqual(sig, mac(body))) return undefined;
    let payload;
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return undefined; }
    if (payload.t !== type) return undefined;
    if (payload.exp !== undefined && payload.exp < now()) return undefined;
    return payload;
  };

  // ---- phone connection ---------------------------------------------------

  let device = null; // { ws, info, alive }
  const pending = new Map(); // command id -> { resolve, reject, timer }

  function sendCommand(name, args) {
    return new Promise((resolve, reject) => {
      if (!device) {
        return reject(new Error('The phone is not connected to the relay. Open the Phone Relay app on the phone and check that it shows "Connected".'));
      }
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('The phone did not answer in time. It may be asleep or offline.'));
      }, COMMAND_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      device.ws.send(JSON.stringify({ type: 'command', id, name, args }));
    });
  }

  function onDeviceMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'hello' && device) {
      device.info = msg.info ?? {};
    } else if (msg.type === 'result') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result ?? {});
      else p.reject(new Error(typeof msg.error === 'string' ? msg.error : 'The phone reported an error.'));
    }
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  wss.on('connection', ws => {
    if (device) device.ws.close(4000, 'replaced by a newer connection');
    const me = { ws, info: {}, alive: true };
    device = me;
    ws.on('message', onDeviceMessage);
    ws.on('pong', () => { me.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => { if (device === me) device = null; });
  });
  const heartbeat = setInterval(() => {
    if (!device) return;
    if (!device.alive) return device.ws.terminate();
    device.alive = false;
    device.ws.ping();
  }, 25_000);
  heartbeat.unref();

  function handleUpgrade(req, socket, head) {
    const reject = status => { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    if (new URL(req.url, 'http://x').pathname !== '/device') return reject('404 Not Found');
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!m || !safeEqual(m[1], deviceToken)) return reject('401 Unauthorized');
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  }

  // ---- OAuth --------------------------------------------------------------

  const codes = new Map(); // authorization code -> { clientId, challenge, redirectUri, exp }
  const sweep = setInterval(() => { for (const [k, v] of codes) if (v.exp < now()) codes.delete(k); }, 60_000);
  sweep.unref();

  const clientSecretFor = clientId => mac(`client-secret:${clientId}`);
  const clientsStore = {
    // A client_id is the signed registration itself, so nothing needs storing.
    getClient(clientId) {
      const reg = unsign(clientId, 'client');
      if (!reg) return undefined;
      return {
        client_id: clientId,
        redirect_uris: reg.uris,
        client_name: reg.name,
        token_endpoint_auth_method: reg.pub ? 'none' : 'client_secret_post',
        ...(reg.pub ? {} : { client_secret: clientSecretFor(clientId), client_secret_expires_at: 0 }),
      };
    },
    registerClient(client) {
      const uris = client.redirect_uris.map(String);
      if (uris.length > 5 || uris.some(u => u.length > 300)) throw new InvalidGrantError('Too many or too long redirect URIs');
      const pub = client.token_endpoint_auth_method === 'none';
      const clientId = sign({ t: 'client', uris, name: String(client.client_name ?? '').slice(0, 80), pub, iat: now() });
      return {
        ...client,
        client_id: clientId,
        client_id_issued_at: now(),
        token_endpoint_auth_method: pub ? 'none' : 'client_secret_post',
        client_secret: pub ? undefined : clientSecretFor(clientId),
        client_secret_expires_at: pub ? undefined : 0,
      };
    },
  };

  const issueTokens = clientId => ({
    access_token: sign({ t: 'access', cid: clientId, exp: now() + ACCESS_TOKEN_TTL }),
    token_type: 'bearer',
    expires_in: ACCESS_TOKEN_TTL,
    refresh_token: sign({ t: 'refresh', cid: clientId, exp: now() + REFRESH_TOKEN_TTL }),
  });

  const loginPage = ({ clientName, redirectHost, request, error }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Phone Relay sign-in</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;background:#f4f4f5;color:#18181b;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;padding:2rem;border-radius:12px;max-width:22rem;width:calc(100% - 4rem);box-shadow:0 1px 4px #0002}
h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.5rem 0;color:#52525b;font-size:.9rem}
input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;border-radius:8px;margin-top:.75rem}
input{border:1px solid #a1a1aa}button{border:0;background:#18181b;color:#fff;cursor:pointer}
.err{color:#b91c1c}code{word-break:break-all}
</style></head><body><main>
<h1>Allow access to your phone?</h1>
<p><strong>${escapeHtml(clientName || 'An application')}</strong> wants to control the phone connected to this relay. After sign-in you are sent to <code>${escapeHtml(redirectHost)}</code>.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/login">
<input type="hidden" name="request" value="${escapeHtml(request)}">
<input type="password" name="password" placeholder="Relay password" autocomplete="current-password" autofocus required>
<button type="submit">Sign in and allow</button>
</form></main></body></html>`;

  const pageHeaders = res => res.set({
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action *; frame-ancestors 'none'",
  });

  const provider = {
    clientsStore,
    // The SDK has already checked client_id and redirect_uri. Show the password form;
    // the authorization request travels through it as a signed, short-lived blob.
    async authorize(client, params, res) {
      const request = sign({
        t: 'login', cid: client.client_id, uri: params.redirectUri, state: params.state,
        challenge: params.codeChallenge, exp: now() + LOGIN_FORM_TTL,
      });
      pageHeaders(res).send(loginPage({ clientName: client.client_name, redirectHost: new URL(params.redirectUri).host, request }));
    },
    async challengeForAuthorizationCode(client, code) {
      const entry = codes.get(code);
      if (!entry || entry.exp < now() || entry.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
      return entry.challenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
      const entry = codes.get(code);
      codes.delete(code); // single use
      if (!entry || entry.exp < now() || entry.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
      if (redirectUri !== undefined && redirectUri !== entry.redirectUri) throw new InvalidGrantError('redirect_uri does not match');
      return issueTokens(client.client_id);
    },
    async exchangeRefreshToken(client, refreshToken) {
      const t = unsign(refreshToken, 'refresh');
      if (!t || t.cid !== client.client_id) throw new InvalidGrantError('Invalid refresh token');
      return issueTokens(client.client_id);
    },
    async verifyAccessToken(token) {
      const t = unsign(token, 'access');
      if (!t) throw new InvalidTokenError('Invalid or expired access token');
      return { token, clientId: t.cid, scopes: [], expiresAt: t.exp };
    },
  };

  // ---- HTTP app -----------------------------------------------------------

  const app = express();
  app.set('trust proxy', trustProxy);
  app.disable('x-powered-by');

  app.get('/', (_req, res) => res.type('text').send('Phone relay is running.\n'));
  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  app.use(mcpAuthRouter({ provider, issuerUrl, resourceServerUrl: mcpUrl, resourceName: 'Phone Relay' }));

  let failedLogins = [];
  app.post('/login',
    rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: 'Too many attempts. Try again later.' }),
    express.urlencoded({ extended: false, limit: '8kb' }),
    (req, res) => {
      pageHeaders(res);
      const request = unsign(req.body?.request, 'login');
      const client = request && clientsStore.getClient(request.cid);
      if (!client) return res.status(400).type('text').send('This sign-in page has expired. Start again from Claude.');
      const page = error => loginPage({ clientName: client.client_name, redirectHost: new URL(request.uri).host, request: req.body.request, error });

      failedLogins = failedLogins.filter(t => t > Date.now() - 60 * 60 * 1000);
      if (failedLogins.length >= MAX_FAILED_LOGINS_PER_HOUR) {
        return res.status(429).send(page('Sign-in is locked for a while after too many wrong passwords.'));
      }
      if (!safeEqual(req.body.password ?? '', adminPassword)) {
        failedLogins.push(Date.now());
        return res.status(401).send(page('Wrong password.'));
      }
      const code = b64u(crypto.randomBytes(32));
      codes.set(code, { clientId: client.client_id, challenge: request.challenge, redirectUri: request.uri, exp: now() + AUTH_CODE_TTL });
      const target = new URL(request.uri);
      target.searchParams.set('code', code);
      if (request.state !== undefined) target.searchParams.set('state', request.state);
      res.redirect(302, target.href);
    });

  // ---- MCP tools ----------------------------------------------------------

  const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const reply = result => ({ content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] });
  const forward = name => async args => {
    try { return reply(await sendCommand(name, args)); }
    catch (err) { return { ...reply(err.message), isError: true }; }
  };

  function buildMcpServer() {
    const server = new McpServer({ name: 'phone-relay', version: '0.1.0' });
    server.registerTool('phone_status', {
      description: 'Check whether the phone is connected to the relay, and which device it is.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    }, async () => reply(device ? { connected: true, ...device.info } : { connected: false }));
    server.registerTool('set_alarm', {
      description: "Set an alarm in the phone's clock app. Time is in the phone's local time, 24-hour clock. The phone hands the request to its clock app and cannot confirm that the alarm was saved.",
      inputSchema: {
        hour: z.number().int().min(0).max(23),
        minute: z.number().int().min(0).max(59),
        label: z.string().max(100).optional().describe('Text shown with the alarm'),
        days: z.array(z.enum(DAYS)).optional().describe('Repeat on these weekdays. Omit for a one-time alarm.'),
      },
    }, forward('set_alarm'));
    server.registerTool('open_app', {
      description: 'Open an app on the phone, by its name as shown in the launcher (e.g. "Maps") or by its package name. If the phone is locked the app opens behind the lock screen.',
      inputSchema: { app: z.string().min(1).max(200) },
    }, forward('open_app'));
    server.registerTool('list_apps', {
      description: 'List the apps installed on the phone that can be opened with open_app.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    }, forward('list_apps'));
    return server;
  }

  app.post('/mcp',
    requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) }),
    express.json({ limit: '1mb' }),
    async (req, res) => {
      // Stateless: a fresh server and transport per request.
      const server = buildMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { transport.close(); server.close(); });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        console.error('MCP request failed:', err);
        if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    });
  app.all('/mcp', (_req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));

  const server = http.createServer(app);
  server.on('upgrade', handleUpgrade);
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { PUBLIC_URL, ADMIN_PASSWORD, DEVICE_TOKEN, PORT = '8080', TRUST_PROXY = '1' } = process.env;
  if (!PUBLIC_URL) {
    console.error('Set PUBLIC_URL to the https:// address this relay is reachable at.');
    process.exit(1);
  }
  let server;
  try {
    server = createRelay({ publicUrl: PUBLIC_URL, adminPassword: ADMIN_PASSWORD, deviceToken: DEVICE_TOKEN, trustProxy: Number(TRUST_PROXY) });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  server.listen(Number(PORT), () => console.log(`Phone relay listening on :${PORT}, public URL ${PUBLIC_URL}`));
}
