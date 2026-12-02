import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lesheng-idor-test-'));
process.env.LESHENG_DATA_DIR = path.join(tempRoot, 'data');
process.env.LESHENG_UPLOAD_DIR = path.join(tempRoot, 'uploads');
process.env.LESHENG_NO_LISTEN = '1';

const { server, wss } = await import('../src/index.js');

async function startServer() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

async function registerUser(httpUrl, email, name) {
  const res = await fetch(`${httpUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', name }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

test('Blocks cross-user audio upload IDOR, room IDOR, duplicate character creation, and unwhitelisted settings', async (t) => {
  const httpUrl = await startServer();
  const audioDir = path.join(tempRoot, 'uploads', 'audio');

  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise(resolve => wss.close(() => resolve()));
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const userA = await registerUser(httpUrl, 'alice@example.com', 'Alice');
  const userB = await registerUser(httpUrl, 'bob@example.com', 'Bob');

  // 1. User A uploads audio for song_001
  const formA = new FormData();
  formA.append('audio', new Blob([Buffer.from('ID3-alice')], { type: 'audio/mpeg' }), 'alice.mp3');
  const uploadA = await fetch(`${httpUrl}/api/songs/song_001/audio`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA.token}` },
    body: formA,
  });
  assert.equal(uploadA.status, 201);
  const filesAfterA = fs.readdirSync(audioDir);
  assert.equal(filesAfterA.length, 1);

  // 2. User B tries to overwrite User A's uploaded audio -> 403 and temp file removed
  const formB = new FormData();
  formB.append('audio', new Blob([Buffer.from('ID3-bob')], { type: 'audio/mpeg' }), 'bob.mp3');
  const uploadB = await fetch(`${httpUrl}/api/songs/song_001/audio`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userB.token}` },
    body: formB,
  });
  assert.equal(uploadB.status, 403);
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(fs.readdirSync(audioDir), filesAfterA);

  // 3. User A creates a listening room; User B cannot GET it (403)
  const roomRes = await fetch(`${httpUrl}/api/listening/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
    body: JSON.stringify({ guest: 'character_002', songId: 'song_001' }),
  });
  assert.equal(roomRes.status, 201);
  const room = await roomRes.json();

  const bReadRoom = await fetch(`${httpUrl}/api/listening/rooms/${room.id}`, {
    headers: { Authorization: `Bearer ${userB.token}` },
  });
  assert.equal(bReadRoom.status, 403);

  // 4. Duplicate POST /api/characters blocked with 409
  const dupChar = await fetch(`${httpUrl}/api/characters`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
    body: JSON.stringify({ name: 'SecondChar' }),
  });
  assert.equal(dupChar.status, 409);

  // 5. PUT /api/profile drops non-whitelisted settings and non-boolean values
  const profRes = await fetch(`${httpUrl}/api/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
    body: JSON.stringify({
      settings: {
        autoplay: false,
        strangerMessages: 'invalid',
        isAdmin: true,
        role: 'admin',
      },
    }),
  });
  assert.equal(profRes.status, 200);
  const updatedUser = await profRes.json();
  assert.equal(updatedUser.settings.autoplay, false);
  assert.equal(updatedUser.settings.strangerMessages, true);
  assert.equal(updatedUser.settings.isAdmin, undefined);
  assert.equal(updatedUser.settings.role, undefined);
});
