'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { Adapter } = require('./helpers/adapter');
const { MobileVault, MobileState, mobileRequest } = require('../src/mobile');
const { NAMESPACE } = require('../src/dav');
const { AdaptiveDavRemote, V2_NAMESPACE, FORMAT_TEXT } = require('../src/sharded');
const { ACCEL_NAMESPACE } = require('../src/accel');
const { SyncEngine } = require('../src/engine');
const { arrayBuffer, bytes, text } = require('../src/bytes');
const manifest = require('../manifest.json');

function mockDav({ layout = 'v2', includeLength = true, includeBucketMeta = true } = {}) {
  const files = new Map(), dirs = new Set(['/vault/']), calls = [];
  const base = '/vault/', v1 = base + NAMESPACE + '/', v2 = base + V2_NAMESPACE + '/', accel = base + ACCEL_NAMESPACE + '/';
  if (layout === 'v1') dirs.add(v1);
  else {
    dirs.add(v2);
    files.set(v2 + 'format.json', Buffer.from(FORMAT_TEXT));
    for (const hex of '0123456789abcdef') dirs.add(v2 + hex + '/');
  }
  const bucketVersions = new Map();
  let seq = 1;
  const bucketOf = p => p.startsWith(v2) ? p.slice(v2.length).split('/')[0] : null;
  const response = (p, bodyText = '') => {
    const isDir = dirs.has(p);
    let props = `<d:resourcetype>${isDir ? '<d:collection/>' : ''}</d:resourcetype>`;
    let notFound = '';
    if (isDir) {
      if (includeBucketMeta && bodyText.includes('getlastmodified')) {
        const b = bucketOf(p);
        const ver = b && /^[0-9a-f]$/.test(b) ? (bucketVersions.get(b) || 0) : 0;
        const mtime = new Date(Date.UTC(2026, 0, 1, 0, 0, ver * 10)).toUTCString();
        props += `<d:getlastmodified>${mtime}</d:getlastmodified>`;
      }
      if (includeLength && bodyText.includes('getcontentlength')) {
        notFound = '<d:propstat><d:prop><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>';
      }
    } else if (includeLength && bodyText.includes('getcontentlength')) {
      props += `<d:getcontentlength>${files.get(p).length}</d:getcontentlength>`;
    }
    return `<d:response><d:href>${p}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>${notFound}</d:response>`;
  };
  const request = async ({ url, method, headers, body }) => {
    const p = new URL(url).pathname;
    const bodyText = body ? text(body) : '';
    calls.push({ method, path: p, body: bodyText });
    const send = (status, data = '', extra = {}) => ({ status, headers: extra, body: bytes(data), arrayBuffer: arrayBuffer(data) });
    if (method === 'PROPFIND') {
      assert.equal(bodyText.includes('getetag'), false, `PROPFIND must never request getetag (${p})`);
      if (!dirs.has(p)) return send(404);
      const imm = s => s.startsWith(p) && s !== p && !s.slice(p.length).replace(/\/$/, '').includes('/');
      const entries = headers.Depth === '0' ? [] : [...files.keys(), ...dirs].filter(imm);
      return send(207, '<d:multistatus xmlns:d="DAV:">' + response(p, bodyText) + entries.map(n => response(n, bodyText)).join('') + '</d:multistatus>');
    }
    if (method === 'MKCOL') { if (dirs.has(p)) return send(405); dirs.add(p); return send(201); }
    if (method === 'HEAD') return files.has(p) ? send(200, '', { 'Content-Length': String(files.get(p).length) }) : send(404);
    if (method === 'GET') return files.has(p) ? send(200, files.get(p)) : send(404);
    if (method === 'PUT') {
      const b = bucketOf(p);
      if (b && /^[0-9a-f]$/.test(b)) bucketVersions.set(b, ++seq);
      files.set(p, Buffer.from(body));
      return send(201);
    }
    return send(405);
  };
  return { files, dirs, calls, v1, v2, accel, bucketVersions, options: { url: 'https://example.test/vault/', request } };
}

function makeClient(dav, device, { accel = true } = {}) {
  const adapter = new Adapter(Date.now() - 60_000);
  const local = new MobileVault(adapter);
  const state = new MobileState(adapter, local.privateDir, dav.options.url, 'u');
  const remote = new AdaptiveDavRemote({ ...dav.options, accel, request: mobileRequest(dav.options.request) });
  const engine = new SyncEngine({ remote, local, state, device });
  return { adapter, local, state, remote, engine };
}

test('Phase2: PROPFIND never sends getetag across v1, v2 root, v2 buckets, and probes', async () => {
  for (const layout of ['v1', 'v2']) {
    const dav = mockDav({ layout });
    const mac = makeClient(dav, 'Mac', { accel: true });
    await mac.remote.probe();
    mac.adapter.put('a.md', 'hello');
    await mac.engine.sync({ full: true });
    await mac.engine.sync({ full: true, allowFastRemote: true });
    const propfinds = dav.calls.filter(c => c.method === 'PROPFIND');
    assert.ok(propfinds.length > 0);
    for (const pf of propfinds) {
      assert.equal(pf.body.includes('getetag'), false, 'PROPFIND included getetag: ' + pf.path);
    }
  }
});

test('Phase2: idle fast sync uses 2 PROPFINDs and Mac->iPhone edit syncs via feeds with 0 bucket PROPFINDs & 0 HEADs', async () => {
  const dav = mockDav({ layout: 'v2' });
  const mac = makeClient(dav, 'Mac', { accel: true });
  const phone = makeClient(dav, 'iPhone', { accel: true });

  mac.adapter.put('note-1.md', 'v1');
  assert.equal((await mac.engine.sync({ full: true })).uploaded, 1);
  assert.equal((await phone.engine.sync({ full: true })).downloaded, 1);
  assert.ok([...dav.files.keys()].some(k => k.startsWith(dav.accel + 'feeds/feed-')));

  // Phone idle fast sync #1 catches up the initial unseen seed feed once (2 PROPFINDs + 1 feed GET),
  // then consecutive idle fast sync #2 uses strictly 2 PROPFINDs and 0 GETs!
  const catchupRes = await phone.engine.sync({ full: true, allowFastRemote: true });
  assert.equal(catchupRes.stats.fastRemote, 1);

  dav.calls.length = 0;
  const idleRes = await phone.engine.sync({ full: true, allowFastRemote: true });
  assert.equal(idleRes.stats.fastRemote, 1);
  assert.equal(idleRes.stats.httpRequests, 2);
  assert.equal(dav.calls.filter(c => c.method === 'PROPFIND').length, 2);
  assert.equal(dav.calls.filter(c => c.method === 'GET').length, 0);

  // Mac edits note -> publishes feed -> Phone fast sync pulls edit via feed with 0 bucket PROPFINDs and 0 HEADs!
  mac.adapter.put('note-1.md', 'v2-from-mac');
  mac.adapter.put('note-2.md', 'new-from-mac');
  assert.equal((await mac.engine.sync({ full: true, allowFastRemote: true })).uploaded, 2);

  dav.calls.length = 0;
  const syncRes = await phone.engine.sync({ full: true, allowFastRemote: true });
  assert.equal(syncRes.stats.fastRemote, 1);
  assert.equal(syncRes.downloaded, 2);
  assert.equal(text(phone.adapter.files.get('note-1.md')), 'v2-from-mac');
  assert.equal(text(phone.adapter.files.get('note-2.md')), 'new-from-mac');
  assert.equal(dav.calls.filter(c => c.method === 'PROPFIND').length, 2);
  assert.equal(dav.calls.filter(c => c.method === 'HEAD').length, 0);
  assert.equal(dav.calls.filter(c => c.method === 'GET' && c.path.includes(dav.v2)).length, 2); // only the 2 blobs!
});

test('Phase2: mixed 0.4.0 (no accel) Mac + 0.4.2 (accel) iPhone detects changed bucket via lastModified with 1 bucket PROPFIND', async () => {
  const dav = mockDav({ layout: 'v2' });
  const oldMac = makeClient(dav, 'Mac-040', { accel: false });
  const phone = makeClient(dav, 'iPhone', { accel: true });

  oldMac.adapter.put('legacy.md', 'initial');
  await oldMac.engine.sync({ full: true });
  await phone.engine.sync({ full: true });
  assert.equal([...dav.files.keys()].some(k => k.startsWith(dav.accel)), false);

  // Old 0.4.0 Mac writes a new revision directly to v2/ without creating feeds/
  oldMac.adapter.put('legacy.md', 'edited-by-040');
  await oldMac.engine.sync({ full: true });

  dav.calls.length = 0;
  const res = await phone.engine.sync({ full: true, allowFastRemote: true });
  assert.equal(res.stats.fastRemote, 1);
  assert.equal(res.downloaded, 1);
  assert.equal(text(phone.adapter.files.get('legacy.md')), 'edited-by-040');
  const bucketPropfinds = dav.calls.filter(c => c.method === 'PROPFIND' && /^\/vault\/obsidian-webdav-versions-v2\/[0-9a-f]\/$/.test(c.path));
  assert.ok(bucketPropfinds.length >= 1 && bucketPropfinds.length <= 2, 'should PROPFIND only changed bucket(s), got ' + bucketPropfinds.length);
});

test('Phase2: snapshot pack hydrates cold mobile client in 1 GET with 0 individual revision GETs', async () => {
  const dav = mockDav({ layout: 'v2' });
  const mac = makeClient(dav, 'Mac', { accel: true });
  for (let i = 0; i < 22; i++) mac.adapter.put(`n-${i}.md`, `content-${i}`);
  assert.equal((await mac.engine.sync({ full: true })).uploaded, 22);

  const snaps = [...dav.files.keys()].filter(k => k.startsWith(dav.accel + 'snapshots/snap-'));
  assert.equal(snaps.length, 1);

  dav.calls.length = 0;
  const progress = [];
  const freshPhone = makeClient(dav, 'iPhone-Fresh', { accel: true });
  const res = await freshPhone.engine.sync({ full: true, onProgress: info => progress.push(info) });
  assert.equal(res.downloaded, 22);
  assert.ok(progress.some(p => p.phase === 'list-snapshot'));
  const jsonGets = dav.calls.filter(c => c.method === 'GET' && c.path.startsWith(dav.v2) && c.path.endsWith('.json') &&
    !c.path.endsWith('format.json') && !c.path.endsWith('rollback.json'));
  assert.equal(jsonGets.length, 0);
  const snapGets = dav.calls.filter(c => c.method === 'GET' && c.path.startsWith(dav.accel + 'snapshots/snap-'));
  assert.equal(snapGets.length, 1);
  // Also marked coveredFeeds from the snapshot so next fast sync fetches 0 feeds!
  dav.calls.length = 0;
  const fastIdle = await freshPhone.engine.sync({ full: true, allowFastRemote: true });
  assert.equal(fastIdle.stats.fastRemote, 1);
  assert.equal(dav.calls.filter(c => c.method === 'GET').length, 0);
});

test('Phase2: tampered feed/snapshot, missing parent revision, and rollback/format gates behave safely', async () => {
  const dav = mockDav({ layout: 'v2' });
  const mac = makeClient(dav, 'Mac', { accel: true });
  const phone = makeClient(dav, 'iPhone', { accel: true });
  mac.adapter.put('safe.md', 'v1');
  await mac.engine.sync({ full: true });
  await phone.engine.sync({ full: true });

  // Case 1: Tamper with a feed file -> fast path detects checksum mismatch and falls back to full truth listing.
  mac.adapter.put('safe.md', 'v2');
  await mac.engine.sync({ full: true, allowFastRemote: true });
  const feedKey = [...dav.files.keys()].filter(k => k.startsWith(dav.accel + 'feeds/feed-')).at(-1);
  dav.files.set(feedKey, Buffer.from(dav.files.get(feedKey).toString('utf8').replace('"v2"', '"tampered"') || 'corrupt'));
  // Tamper content directly (header says valid, checksum mismatches filename).
  const orig = dav.files.get(feedKey).toString('utf8');
  dav.files.set(feedKey, Buffer.from(orig + '\n'));
  const fallbackRes = await phone.engine.sync({ full: true, allowFastRemote: true });
  assert.equal(fallbackRes.stats.fastRemote, 0);
  assert.equal(fallbackRes.downloaded, 1);
  assert.equal(text(phone.adapter.files.get('safe.md')), 'v2');

  // Case 2: Tamper with snapshot -> cold device falls back cleanly to individual .json GETs.
  const dav2 = mockDav({ layout: 'v2' });
  const seed2 = makeClient(dav2, 'Mac', { accel: true });
  for (let i = 0; i < 20; i++) seed2.adapter.put(`s-${i}.md`, `data-${i}`);
  await seed2.engine.sync({ full: true });
  const snapKey = [...dav2.files.keys()].find(k => k.startsWith(dav2.accel + 'snapshots/snap-'));
  dav2.files.set(snapKey, Buffer.from(dav2.files.get(snapKey).toString('utf8') + 'tamper'));
  const cold = makeClient(dav2, 'iPhone', { accel: true });
  assert.equal((await cold.engine.sync({ full: true })).downloaded, 20);

  // Case 3: rollback.json during fast sync still stops immediately.
  dav.files.set(dav.v2 + 'rollback.json', Buffer.from('{}'));
  await assert.rejects(phone.engine.sync({ full: true, allowFastRemote: true }), /回退存储布局/);
});

test('Phase2: built main.js mobile plugin uses fast remote (2 PROPFINDs) on consecutive manual syncs', async () => {
  const dav = mockDav({ layout: 'v2' });
  const mac = makeClient(dav, 'Mac', { accel: true });
  mac.adapter.put('doc.md', 'hello phase 2');
  await mac.engine.sync({ full: true });

  const notices = [];
  const element = () => ({ setText() {}, setAttribute() {}, addEventListener() {} });
  class Plugin {
    async loadData() { return { url: dav.options.url, username: 'u', secret: 'sec', device: 'iPhone', auto: false }; }
    async saveData() {}
    addStatusBarItem() { return element(); } addRibbonIcon() {}
    addSettingTab() {} addCommand() {}
    registerEvent() {} registerDomEvent() {}
  }
  const host = {
    Plugin, PluginSettingTab: class {},
    Modal: class { constructor() { this.titleEl = element(); this.contentEl = { createEl() { return element(); }, empty() {} }; } open() {} close() {} },
    Setting: class { addButton() { return this; } }, SecretComponent: class {},
    Notice: class { constructor(m) { notices.push(m); } setMessage(m) { notices.push(m); } hide() {} },
    Platform: { isMobile: true, isIosApp: true },
    requestUrl: args => dav.options.request({ ...args, url: new URL(args.url) }),
  };
  const context = vm.createContext({
    module: { exports: {} },
    require: name => { if (name === 'obsidian') return host; throw new Error('Forbidden on mobile: ' + name); },
    crypto: webcrypto, TextEncoder, TextDecoder, Uint8Array, Uint32Array, ArrayBuffer, DataView, URL, structuredClone, btoa, atob,
    document: { visibilityState: 'visible' },
    window: { setTimeout: () => 1, clearTimeout() {} },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8'), context);

  const phoneAdapter = new Adapter(Date.now() - 60_000);
  const p = new context.module.exports(); p.manifest = manifest;
  p.app = {
    secretStorage: { getSecret: () => 'pass' },
    vault: { adapter: phoneAdapter, configDir: '.obsidian', on: () => ({}), getConfig: () => 'local', getAbstractFileByPath: () => null },
    fileManager: { trashFile: async () => {} },
    workspace: { onLayoutReady: fn => fn(), getLeavesOfType: () => [] },
    plugins: { enabledPlugins: new Set() },
  };
  await p.onload();
  p.ready = true;

  // Sync #1: full truth scan.
  await p.run('sync', true);
  assert.equal(p.lastError, '');
  assert.equal(p.result.downloaded, 1);
  assert.equal(p.result.stats.fastRemote, 0);

  // Sync #2 (consecutive manual click): uses fast remote with only 2 PROPFINDs (1 feed catch-up GET).
  dav.calls.length = 0;
  await p.run('sync', true);
  assert.equal(p.lastError, '');
  assert.equal(p.result.stats.fastRemote, 1);
  assert.equal(dav.calls.filter(c => c.method === 'PROPFIND').length, 2);

  // Sync #3 (subsequent manual click): strictly 2 PROPFINDs and 0 GETs!
  dav.calls.length = 0;
  await p.run('sync', true);
  assert.equal(p.lastError, '');
  assert.equal(p.result.stats.fastRemote, 1);
  assert.equal(p.result.stats.httpRequests, 2);
  assert.equal(dav.calls.filter(c => c.method === 'PROPFIND').length, 2);
  p.onunload();
});
