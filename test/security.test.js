const test = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');

const SECRET = 's'.repeat(32);

process.env.UPLOAD_SECRET = SECRET;
process.env.ADMIN_EMAILS = 'admin@example.test';
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_ARCHIVE_CHAT_ID = '-1001';

// In-memory Firestore: just what photo-service uses.
const store = {};
const ref = (path) => ({
  path,
  get: async () => ({ exists: path in store, data: () => store[path] }),
});
const db = {
  settings() {},
  collection: (name) => ({
    doc: (id) => ref(`${name}/${id}`),
    get: async () => ({
      docs: Object.keys(store).filter((path) => path.startsWith(`${name}/`)).map((path) => ({ ref: ref(path), data: () => store[path] })),
    }),
  }),
  batch() {
    const steps = [];
    return {
      set: (r, data) => steps.push(() => { store[r.path] = data; }),
      update: (r, data) => steps.push(() => { Object.assign(store[r.path], data); }),
      delete: (r) => steps.push(() => { delete store[r.path]; }),
      commit: async () => steps.forEach((step) => step()),
    };
  },
};
const auth = {
  verifyIdToken: async (token, checkRevoked) => {
    if (token === 'revoked' && checkRevoked) throw new Error('revoked');
    if (token !== 'admin' && token !== 'revoked') throw new Error('invalid');
    return { email: 'admin@example.test', email_verified: true };
  },
};
const stub = (name, exports) => {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('firebase-admin/app', { getApps: () => [{}], initializeApp() {}, cert() {} });
stub('firebase-admin/firestore', { getFirestore: () => db, FieldValue: {} });
stub('firebase-admin/auth', { getAuth: () => auth });

const archive = require('../src/telegram-archive');
const removed = [];
archive.deleteArchived = async (original) => removed.push(original.messageId);

const service = require('../src/photo-service');
const { startUploadServer } = require('../src/upload-server');

const archived = {
  provider: 'telegram', chatId: '-1001', messageId: 7, link: 'https://t.me/c/1/7',
  fileId: 'f', fileUniqueId: 'u', fileName: 'a.jpg', mimeType: 'image/jpeg', size: 5,
};

test('the public photo document gets only the name and size of its original', async () => {
  store['photos/p1'] = { url: 'x' };
  await service.linkOriginal('p1', archived);
  assert.deepStrictEqual(store['photos/p1'].original, { fileName: 'a.jpg', size: 5 });
  assert.deepStrictEqual(await service.getOriginal('p1'), archived);
});

test('deleting a photo removes its original, old document layout included', async () => {
  store['photos/old'] = { original: { ...archived, messageId: 8 } };
  await service.deletePhoto('p1');
  await service.deletePhoto('old');
  assert.deepStrictEqual(removed, [7, 8]);
  assert.deepStrictEqual(store, {});
});

test('stored coordinates are rounded to about 1 km, only when asked to write', async () => {
  const { coarsenAll } = require('../scripts_coarsen_gps');
  store['photos/fine'] = { gps: { latitude: 25.034, longitude: -121.565 } };
  store['photos/coarse'] = { gps: { latitude: 25.03, longitude: 121.5 } };
  store['photos/none'] = {};
  assert.deepStrictEqual(await coarsenAll({ write: false }), { photos: 3, changed: 1 });
  assert.strictEqual(store['photos/fine'].gps.latitude, 25.034);
  await coarsenAll({ write: true });
  assert.deepStrictEqual(store['photos/fine'].gps, { latitude: 25.03, longitude: -121.56 });
  assert.deepStrictEqual(await coarsenAll({ write: true }), { photos: 3, changed: 0 });
  Object.keys(store).forEach((path) => delete store[path]);
});

test('who may call what', async (t) => {
  const server = startUploadServer(0);
  t.after(() => server.close());
  await once(server, 'listening');
  const call = async (method, path, token) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method, headers: { authorization: `Bearer ${token}` },
  })).status;

  // 400: past the auth check, refused only for having no form body.
  assert.strictEqual(await call('POST', '/upload', SECRET), 400);
  assert.strictEqual(await call('DELETE', '/photos/none', SECRET), 401);
  assert.strictEqual(await call('GET', '/photos/none/original', SECRET), 401);
  assert.strictEqual(await call('DELETE', '/photos/none', 'admin'), 404);
  assert.strictEqual(await call('GET', '/photos/none/original', 'admin'), 404);
  assert.strictEqual(await call('DELETE', '/photos/none', 'revoked'), 401);

  // Wrong guesses never lock out the right secret.
  for (let i = 0; i < 25; i += 1) assert.strictEqual(await call('POST', '/upload', 'guess'), 401);
  assert.strictEqual(await call('POST', '/upload', SECRET), 400);
});

test('a secret under 32 characters is ignored', async (t) => {
  const short = SECRET.slice(1);
  process.env.UPLOAD_SECRET = short;
  delete require.cache[require.resolve('../src/upload-server')];
  const server = require('../src/upload-server').startUploadServer(0);
  t.after(() => server.close());
  await once(server, 'listening');
  const res = await fetch(`http://127.0.0.1:${server.address().port}/upload`, {
    method: 'POST', headers: { authorization: `Bearer ${short}` },
  });
  assert.strictEqual(res.status, 401);
});
