import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lesheng-ws-test-'));
process.env.LESHENG_DATA_DIR = path.join(tempRoot, 'data');
process.env.LESHENG_UPLOAD_DIR = path.join(tempRoot, 'uploads');
process.env.LESHENG_NO_LISTEN = '1';

const { server, wss } = await import('../src/index.js');

async function startServer() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    httpUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
  };
}

async function connectWs(url) {
  const ws = new WebSocket(url);
  const firstMsg = once(ws, 'message');
  await once(ws, 'open');
  await firstMsg;
  return ws;
}

test('WebSocket blocks unauthenticated spoof broadcasts and NaN coordinates', async (t) => {
  const { httpUrl, wsUrl } = await startServer();
  const sockets = [];

  t.after(async () => {
    for (const s of sockets) s.terminate();
    for (const client of wss.clients) client.terminate();
    await new Promise(resolve => wss.close(() => resolve()));
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // Register user 1
  const regRes = await fetch(`${httpUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'u1@example.com', password: 'password123', name: '用户一' }),
  });
  assert.equal(regRes.status, 201);
  const { token, characterId } = await regRes.json();

  // HTTP invalid coordinate must return 400 and leave position finite
  const badPosRes = await fetch(`${httpUrl}/api/plaza/${characterId}/position`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ x: 'abc', y: 50 }),
  });
  assert.equal(badPosRes.status, 400);

  const listener = await connectWs(wsUrl);
  const anonSender = await connectWs(wsUrl);
  const ownerSender = await connectWs(`${wsUrl}?token=${token}`);
  sockets.push(listener, anonSender, ownerSender);

  const received = [];
  listener.on('message', buf => received.push(JSON.parse(buf.toString())));

  // 1. Unauthenticated client tries to spoof community:post -> must NOT broadcast
  anonSender.send(JSON.stringify({ type: 'community:post', item: { id: 'fake', content: 'spoofed' } }));
  // 2. Owner sends non-numeric position -> must be ignored cleanly
  ownerSender.send(JSON.stringify({ type: 'plaza:move', id: characterId, position: { x: 'bad', y: null } }));
  await new Promise(r => setTimeout(r, 80));
  assert.equal(received.length, 0);

  // 3. Owner sends valid plaza:move (out of bounds gets clamped) -> broadcast arrives
  const movePromise = once(listener, 'message');
  ownerSender.send(JSON.stringify({ type: 'plaza:move', id: characterId, position: { x: 150, y: 2 }, extra: 'ignored' }));
  const [raw] = await movePromise;
  const msg = JSON.parse(raw.toString());
  assert.deepEqual(msg, { type: 'plaza:move', id: characterId, position: { x: 92, y: 12 } });
});
