// End-to-end test: real OAuth flow (register, sign in, PKCE, token), a fake
// phone on the WebSocket, and tool calls through the MCP client.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test, before, after } from 'node:test';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createRelay } from './server.js';

const PASSWORD = 'correct horse battery';
const DEVICE_TOKEN = 'device-token-0123456789abcdef';
let server, base;

before(async () => {
  // The SDK insists on an https issuer except for localhost.
  server = createRelay({ publicUrl: 'http://localhost:0', adminPassword: PASSWORD, deviceToken: DEVICE_TOKEN, trustProxy: 0 });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const form = obj => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(obj) });

async function register() {
  const res = await fetch(`${base}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: ['https://client.example/cb'], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

async function signIn(client, password = PASSWORD) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: 'https://client.example/cb', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' });
  const page = await fetch(`${base}/authorize?${q}`);
  assert.equal(page.status, 200);
  const request = /name="request" value="([^"]+)"/.exec(await page.text())[1];
  const login = await fetch(`${base}/login`, { ...form({ request, password }), redirect: 'manual' });
  return { login, verifier };
}

async function getTokens() {
  const client = await register();
  const { login, verifier } = await signIn(client);
  assert.equal(login.status, 302);
  const redirect = new URL(login.headers.get('location'));
  assert.equal(redirect.origin + redirect.pathname, 'https://client.example/cb');
  assert.equal(redirect.searchParams.get('state'), 'xyz');
  const code = redirect.searchParams.get('code');
  const exchange = () => fetch(`${base}/token`, form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: 'https://client.example/cb' }));
  const res = await exchange();
  assert.equal(res.status, 200);
  assert.equal((await exchange()).status, 400, 'authorization code is single use');
  return { client, tokens: await res.json() };
}

function fakePhone(token = DEVICE_TOKEN) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/device`, { headers: { authorization: `Bearer ${token}` } });
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'hello', info: { model: 'Fake Phone' } }));
      resolve(ws);
    });
    ws.on('error', reject);
    ws.on('message', raw => {
      const msg = JSON.parse(raw);
      const result = msg.name === 'open_app' && msg.args.app === 'Nope'
        ? { ok: false, error: 'No app named "Nope".' }
        : { ok: true, result: { did: msg.name, args: msg.args } };
      ws.send(JSON.stringify({ type: 'result', id: msg.id, ...result }));
    });
  });
}

async function mcpClient(accessToken) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }));
  return client;
}

test('MCP endpoint refuses requests without a valid token', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const none = await fetch(`${base}/mcp`, { method: 'POST', headers, body });
  assert.equal(none.status, 401);
  assert.match(none.headers.get('www-authenticate'), /resource_metadata=/);
  const forged = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...headers, authorization: 'Bearer eyJ0IjoiYWNjZXNzIn0.AAAA' }, body });
  assert.equal(forged.status, 401);
});

test('OAuth metadata is published', async () => {
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.ok(as.registration_endpoint && as.authorization_endpoint && as.token_endpoint);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  const rs = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(rs.status, 200);
});

test('wrong password does not sign in', async () => {
  const { login } = await signIn(await register(), 'wrong password');
  assert.equal(login.status, 401);
  assert.equal(login.headers.get('location'), null);
});

test('unregistered redirect_uri and tampered client_id are refused', async () => {
  const client = await register();
  const q = { response_type: 'code', client_id: client.client_id, redirect_uri: 'https://evil.example/cb', code_challenge: 'x', code_challenge_method: 'S256' };
  assert.equal((await fetch(`${base}/authorize?${new URLSearchParams(q)}`)).status, 400);
  const [body, sig] = client.client_id.split('.');
  const forgedBody = Buffer.from(JSON.stringify({ t: 'client', uris: ['https://evil.example/cb'], pub: true })).toString('base64url');
  assert.notEqual(body, forgedBody);
  assert.equal((await fetch(`${base}/authorize?${new URLSearchParams({ ...q, client_id: `${forgedBody}.${sig}` })}`)).status, 400);
});

test('a refresh token cannot be used as an access token, and refresh works', async () => {
  const { client, tokens } = await getTokens();
  await assert.rejects(mcpClient(tokens.refresh_token));
  const res = await fetch(`${base}/token`, form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id }));
  assert.equal(res.status, 200);
  const mcp = await mcpClient((await res.json()).access_token);
  await mcp.close();
});

test('phone WebSocket requires the device token', async () => {
  await assert.rejects(fakePhone('wrong-token'), /401/);
});

test('tool calls reach the phone and results come back', async () => {
  const { tokens } = await getTokens();
  const mcp = await mcpClient(tokens.access_token);
  const names = (await mcp.listTools()).tools.map(t => t.name).sort();
  assert.deepEqual(names, ['list_apps', 'open_app', 'phone_status', 'set_alarm']);

  const offline = await mcp.callTool({ name: 'set_alarm', arguments: { hour: 7, minute: 30 } });
  assert.equal(offline.isError, true);
  assert.match(offline.content[0].text, /not connected/);

  const phone = await fakePhone();
  await new Promise(r => setTimeout(r, 50));
  const status = JSON.parse((await mcp.callTool({ name: 'phone_status', arguments: {} })).content[0].text);
  assert.deepEqual(status, { connected: true, model: 'Fake Phone' });

  const alarm = await mcp.callTool({ name: 'set_alarm', arguments: { hour: 7, minute: 30, label: 'Gym', days: ['mon', 'wed'] } });
  assert.deepEqual(JSON.parse(alarm.content[0].text), { did: 'set_alarm', args: { hour: 7, minute: 30, label: 'Gym', days: ['mon', 'wed'] } });

  const bad = await mcp.callTool({ name: 'set_alarm', arguments: { hour: 25, minute: 0 } });
  assert.equal(bad.isError, true);

  const missing = await mcp.callTool({ name: 'open_app', arguments: { app: 'Nope' } });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /No app named/);

  phone.close();
  await mcp.close();
});
