'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { Adapter } = require('./helpers/adapter');
const { MobileVault, MobileState, mobileRequest } = require('../src/mobile');
const { DiskVault, DiskState } = require('../src/local');
const { DavRemote, NAMESPACE } = require('../src/dav');
const { AdaptiveDavRemote, V2_NAMESPACE, FORMAT_TEXT } = require('../src/sharded');
const { SyncEngine } = require('../src/engine');
const { SyncScheduler } = require('../src/scheduler');
const { makeRevision } = require('../src/protocol');
const { arrayBuffer, bytes, digest, text } = require('../src/bytes');
const manifest = require('../manifest.json');

function mockDav({ layout = 'v1', includeLength = true, includeBucketMeta = true, staticBucketMeta = false } = {}) {
  const files = new Map(), dirs = new Set(['/vault/']), calls = [];
  const base = '/vault/', v1 = base + NAMESPACE + '/', v2 = base + V2_NAMESPACE + '/';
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
    const wantsEtag = bodyText.includes('getetag');
    let props = `<d:resourcetype>${isDir ? '<d:collection/>' : ''}</d:resourcetype>`;
    let notFound = '';
    if (isDir) {
      if (includeBucketMeta) {
        const b = bucketOf(p);
        const ver = b && /^[0-9a-f]$/.test(b) && !staticBucketMeta ? (bucketVersions.get(b) || 0) : 0;
        const mtime = new Date(Date.UTC(2026, 0, 1, 0, 0, ver * 10)).toUTCString();
        if (wantsEtag) {
          const tag = b && /^[0-9a-f]$/.test(b) ? (staticBucketMeta ? 'static-etag' : `"v-${ver}"`) : '"dir"';
          props += `<d:getetag>${tag}</d:getetag>`;
        }
        props += `<d:getlastmodified>${mtime}</d:getlastmodified>`;
      }
      if (includeLength) notFound = '<d:propstat><d:prop><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>';
    } else if (includeLength) {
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
  return { files, dirs, calls, v1, v2, options: { url: 'https://example.test/vault/', request } };
}

test('Phase1: revision metadata cache avoids re-GETting historical .json on cold restart and recovers from corruption', async t => {
  for (const layout of ['v1', 'v2']) {
    const dav = mockDav({ layout });
    const adapter = new Adapter();
    const mkMobile = () => {
      const local = new MobileVault(adapter);
      const state = new MobileState(adapter, local.privateDir, dav.options.url, 'u');
      const remote = new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(dav.options.request) });
      return { local, state, remote, engine: new SyncEngine({ remote, local, state, device: 'iPhone' }) };
    };
    const seed = mkMobile();
    for (let i = 0; i < 6; i++) adapter.put(`note-${i}.md`, `content-${i}`);
    assert.equal((await seed.engine.sync()).uploaded, 6);
    assert.ok(adapter.files.has(seed.state.revisionCacheFile));

    dav.calls.length = 0;
    const coldPhone = mkMobile();
    assert.equal((await coldPhone.engine.sync()).uploaded, 0);
    const revGets = dav.calls.filter(c => c.method === 'GET' && !c.path.endsWith('format.json') && !c.path.endsWith('rollback.json'));
    assert.equal(revGets.length, 0);

    // Corrupt cache heals automatically on next cold start.
    adapter.put(seed.state.revisionCacheFile, '{broken\n');
    dav.calls.length = 0;
    const repaired = mkMobile();
    await repaired.engine.sync();
    const repairedGets = dav.calls.filter(c => c.method === 'GET' && !c.path.endsWith('format.json') && !c.path.endsWith('rollback.json'));
    assert.equal(repairedGets.length, 6);

    // Vanished remote revision still triggers safety error even when cached locally.
    const prefix = layout === 'v1' ? dav.v1 : dav.v2;
    const jsonKey = [...dav.files.keys()].find(k => k.startsWith(prefix) && k.endsWith('.json') && !k.endsWith('format.json'));
    dav.files.delete(jsonKey);
    await assert.rejects(mkMobile().engine.sync(), /缺少以前确认|Remote history is incomplete/);
  }

  // Desktop DiskState also persists revision cache.
  const dav = mockDav({ layout: 'v2' });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-rev-cache-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const mkDisk = () => {
    const local = new DiskVault(temp);
    const state = new DiskState(local.privateDir, dav.options.url, 'u');
    const remote = new AdaptiveDavRemote(dav.options);
    return { state, engine: new SyncEngine({ remote, local, state, device: 'Mac' }) };
  };
  const first = mkDisk();
  fs.writeFileSync(path.join(temp, 'mac.md'), 'hello mac');
  assert.equal((await first.engine.sync()).uploaded, 1);
  assert.ok(fs.existsSync(first.state.revisionCacheFile));
  dav.calls.length = 0;
  await mkDisk().engine.sync();
  const diskRevGets = dav.calls.filter(c => c.method === 'GET' && !c.path.endsWith('format.json') && !c.path.endsWith('rollback.json'));
  assert.equal(diskRevGets.length, 0);
});

test('Phase1: PROPFIND getcontentlength eliminates download HEADs and supports 404 propstats with safe fallback', async () => {
  const dav = mockDav({ layout: 'v2', includeLength: true });
  const seedAdapter = new Adapter();
  const seedLocal = new MobileVault(seedAdapter);
  const seedState = new MobileState(seedAdapter, seedLocal.privateDir, dav.options.url, 'u');
  const seedRemote = new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(dav.options.request) });
  const seedEngine = new SyncEngine({ remote: seedRemote, local: seedLocal, state: seedState, device: 'Mac' });
  for (let i = 0; i < 5; i++) seedAdapter.put(`doc-${i}.md`, `payload-${i}`);
  await seedEngine.sync();

  dav.calls.length = 0;
  const phoneAdapter = new Adapter();
  const phoneLocal = new MobileVault(phoneAdapter);
  const phoneState = new MobileState(phoneAdapter, phoneLocal.privateDir, dav.options.url, 'u');
  const phoneRemote = new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(dav.options.request) });
  const phoneEngine = new SyncEngine({ remote: phoneRemote, local: phoneLocal, state: phoneState, device: 'iPhone' });
  assert.equal((await phoneEngine.sync()).downloaded, 5);
  assert.equal(dav.calls.filter(c => c.method === 'HEAD').length, 0);

  // Fallback when server omits getcontentlength still issues HEAD as required on mobile.
  const noLen = mockDav({ layout: 'v1', includeLength: false });
  const body = bytes('no-length-blob'), h = digest(body), rev = makeRevision({ path: 'a.md', blob: h, device: 'seed' });
  noLen.files.set(noLen.v1 + h + '.blob', Buffer.from(body));
  noLen.files.set(noLen.v1 + rev.id + '.json', Buffer.from(JSON.stringify(rev)));
  const a = new Adapter(), l = new MobileVault(a), s = new MobileState(a, l.privateDir, noLen.options.url, 'u');
  const r = new AdaptiveDavRemote({ ...noLen.options, request: mobileRequest(noLen.options.request) });
  assert.equal((await new SyncEngine({ remote: r, local: l, state: s, device: 'iPhone' }).sync()).downloaded, 1);
  assert.equal(noLen.calls.filter(c => c.method === 'HEAD').length, 1);
});

test('Phase1: v2 bucket change detection skips unchanged buckets on incremental sync and disables itself if metadata is static', async () => {
  const dav = mockDav({ layout: 'v2', includeBucketMeta: true });
  const a1 = new Adapter(), a2 = new Adapter();
  const mk = a => {
    const local = new MobileVault(a), state = new MobileState(a, local.privateDir, dav.options.url, 'u');
    const remote = new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(dav.options.request) });
    return { local, engine: new SyncEngine({ remote, local, state, device: 'dev' }) };
  };
  const mac = mk(a1), phone = mk(a2);
  a1.put('a.md', 'hello');
  await mac.engine.sync({ full: true });
  await phone.engine.sync({ full: true });

  // Idle incremental sync on phone: only 1 root PROPFIND (all 16 buckets skipped)!
  dav.calls.length = 0;
  await phone.engine.sync({ full: false, dirty: [] });
  assert.equal(dav.calls.filter(c => c.method === 'PROPFIND').length, 1);

  // Mac modifies a.md -> at most 3 buckets change (old/new json/blob), skipped buckets still save most PROPFINDs.
  a1.put('a.md', 'updated');
  await mac.engine.sync({ full: true });
  dav.calls.length = 0;
  assert.equal((await phone.engine.sync({ full: false, dirty: [] })).downloaded, 1);
  const propfinds = dav.calls.filter(c => c.method === 'PROPFIND').length;
  assert.ok(propfinds >= 2 && propfinds <= 4, `expected 2-4 PROPFINDs, got ${propfinds}`);

  // Full sync still verifies all 16 buckets + v2 root + v1 check = 18 PROPFINDs.
  dav.calls.length = 0;
  await phone.engine.sync({ full: true });
  assert.equal(dav.calls.filter(c => c.method === 'PROPFIND').length, 18);

  // Server with static bucket metadata triggers unreliable fallback -> 18 PROPFINDs on incremental after full detects change.
  const staticDav = mockDav({ layout: 'v2', includeBucketMeta: true, staticBucketMeta: true });
  const b1 = new Adapter(), b2 = new Adapter();
  const mkStatic = a => {
    const local = new MobileVault(a), state = new MobileState(a, local.privateDir, staticDav.options.url, 'u');
    const remote = new AdaptiveDavRemote({ ...staticDav.options, request: mobileRequest(staticDav.options.request) });
    return { remote, engine: new SyncEngine({ remote, local, state, device: 'dev' }) };
  };
  const s1 = mkStatic(b1), s2 = mkStatic(b2);
  b1.put('x.md', 'v1'); await s1.engine.sync({ full: true }); await s2.engine.sync({ full: true });
  b1.put('x.md', 'v2'); await s1.engine.sync({ full: true });
  await s2.engine.sync({ full: true }); // observes changed bucket with unchanged static ETag -> marks unreliable
  assert.equal(s2.remote.sharded.bucketMetadataReliable, 'unreliable');
  staticDav.calls.length = 0;
  await s2.engine.sync({ full: false, dirty: [] });
  assert.equal(staticDav.calls.filter(c => c.method === 'PROPFIND').length, 17);
});

test('Phase1: MobileState slot cache skips repeated reads on idle and catches external slot corruption', async () => {
  const adapter = new Adapter(Date.now() - 10_000);
  const state = new MobileState(adapter, '.obsidian/state', 'https://example.test/vault/', 'u');
  await state.save({ version: 1, known: [], files: [], reviewed: [], absent: [], pending: null });
  await state.load();
  let slotReads = 0;
  const read = adapter.readBinary.bind(adapter);
  adapter.readBinary = async p => { if (/state-[01]\.json$/.test(p)) slotReads++; return read(p); };
  await state.load();
  await state.load();
  assert.equal(slotReads, 0);

  // Mutating a slot externally changes size/mtime -> caught immediately.
  adapter.put(state.directory + '/state-0.json', '{corrupt');
  await assert.rejects(state.load(), /损坏/);
});

test('Phase1: scheduler handles configurable debounce, short vs long background, and clean suspend', async () => {
  let now = 0, nextId = 0;
  const tasks = new Map();
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++nextId; tasks.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: id => tasks.delete(id),
    async tick(ms) {
      const target = now + ms;
      while (true) {
        const next = [...tasks].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        tasks.delete(next[0]); now = next[1].at; await next[1].fn();
      }
      now = target;
    },
  };
  const runs = [];
  const s = new SyncScheduler({ mobile: true, debounceMs: 3000, ...clock, enabled: () => true, active: () => true,
    run: async () => { const t = s.begin(); runs.push({ now, full: t.full, dirty: t.dirty }); s.complete(t, {}); } });
  s.schedule(0); await clock.tick(0);
  assert.equal(runs.length, 1);

  s.change(['fast.md']);
  await clock.tick(2999); assert.equal(runs.length, 1);
  await clock.tick(1); assert.equal(runs.length, 2); assert.equal(runs[1].full, false);

  // Short background (< 5 min) -> incremental sync within 500ms.
  s.background(); await clock.tick(60_000);
  s.foreground(); await clock.tick(500);
  assert.equal(runs.length, 3); assert.equal(runs[2].full, false);

  // Long background (>= 5 min) -> full sync within 1000ms.
  s.background(); await clock.tick(300_000);
  s.foreground(); await clock.tick(1000);
  assert.equal(runs.length, 4); assert.equal(runs[3].full, true);

  // Clean suspend retains dirty without 60s penalty.
  s.change(['unsynced.md']);
  const ticket = s.begin();
  s.suspend();
  assert.equal(s.retryAt, null);
  assert.equal(s.begin().dirty.includes('unsynced.md'), true);
  s.stop();
});

test('Phase1: mobile plugin drains mid-sync background gracefully, auto-cleans empty folders via trash, and updates incremental emptyDirectories', async () => {
  const dav = mockDav({ layout: 'v2' });
  const notices = [], modals = [], events = new Map(), dom = new Map(), trashed = new Map();
  let visibility = 'visible';
  const element = () => ({ setText() {}, setAttribute() {}, addEventListener() {} });
  const tabs = [];
  class Plugin {
    async loadData() { return { url: dav.options.url, username: 'u', secret: 'sec', device: 'iPhone', auto: true, mobileDebounceSeconds: 3, autoCleanEmptyDirectories: true }; }
    async saveData(v) { this.saved = v; }
    addStatusBarItem() { return element(); } addRibbonIcon() {}
    addSettingTab(tab) { tabs.push(tab); }
    addCommand() {}
    registerEvent() {} registerDomEvent(target, name, fn) { dom.set(name, fn); }
  }
  const host = { Plugin, PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } }, Modal: class { constructor() { this.titleEl = element(); this.contentEl = { createEl() { return element(); }, empty() {} }; } open() { modals.push(this); } close() {} },
    Setting: class { addButton() { return this; } }, SecretComponent: class {},
    Notice: class { constructor(m) { notices.push(m); } setMessage() {} hide() {} },
    Platform: { isMobile: true, isIosApp: true },
    requestUrl: args => dav.options.request({ ...args, url: new URL(args.url) }) };
  const doc = { get visibilityState() { return visibility; } };
  const timers = [];
  const context = vm.createContext({
    module: { exports: {} },
    require: name => { if (name === 'obsidian') return host; throw new Error('Forbidden on mobile: ' + name); },
    crypto: webcrypto, TextEncoder, TextDecoder, Uint8Array, Uint32Array, ArrayBuffer, DataView, URL, structuredClone, btoa, atob,
    document: doc,
    window: { setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {} },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8'), context);

  const phoneAdapter = new Adapter();
  phoneAdapter.supportsAtomicEmptyDirectoryRemoval = false;
  let trashOption = 'local';
  const folderObj = p => phoneAdapter.folders.has(p) ? { path: p, children: [] } : null;
  const folderCache = new Map();
  const getAbstractFileByPath = p => {
    if (!phoneAdapter.folders.has(p)) return null;
    if (!folderCache.has(p)) folderCache.set(p, folderObj(p));
    return folderCache.get(p);
  };
  const p = new context.module.exports(); p.manifest = manifest;
  p.app = {
    secretStorage: { getSecret: () => 'pass' },
    vault: {
      adapter: phoneAdapter, configDir: '.obsidian',
      on(name, fn) { events.set(name, fn); return {}; },
      getConfig: key => key === 'trashOption' ? trashOption : undefined,
      getAbstractFileByPath,
    },
    fileManager: {
      async trashFile(file) {
        trashed.set(file.path, file);
        folderCache.delete(file.path);
        phoneAdapter.folders.add('.trash');
        await phoneAdapter.rename(file.path, '.trash/' + file.path);
        events.get('delete')?.(file);
      },
    },
    workspace: { onLayoutReady: fn => fn(), getLeavesOfType: () => [] },
    plugins: { enabledPlugins: new Set() },
  };
  await p.onload();
  p.ready = true;
  assert.equal(tabs[0].app, p.app);

  // Desktop device seeds nested file and unrelated empty folder on phone.
  const macAdapter = new Adapter();
  const macLocal = new MobileVault(macAdapter);
  const macState = new MobileState(macAdapter, macLocal.privateDir, dav.options.url, 'u');
  const macEngine = new SyncEngine({ remote: new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(dav.options.request) }), local: macLocal, state: macState, device: 'Mac' });
  macAdapter.folders.add('docs'); macAdapter.folders.add('docs/sub');
  macAdapter.put('docs/sub/note.md', 'hello');
  await macEngine.sync({ full: true });

  await p.run('sync', true);
  assert.equal(p.lastError, '');
  assert.equal(text(phoneAdapter.files.get('docs/sub/note.md')), 'hello');
  phoneAdapter.folders.add('unrelated-empty');

  // Mac deletes file and syncs; phone runs INCREMENTAL sync -> auto-trashes docs & docs/sub without scheduling extra full round!
  await macAdapter.remove('docs/sub/note.md');
  await macEngine.sync({ full: true });
  const beforeTimers = timers.filter(t => t.ms !== 30_000).length;
  const beforeFullRequested = p.scheduler.fullRequested;
  const incResult = await p.getEngine().sync({
    full: false, dirty: [],
    autoTrashDirectory: (dir, inspect) => p.autoTrashEmptyDirectory(dir, inspect),
  });
  assert.equal(incResult.deleted, 1);
  assert.equal(incResult.cleanedDirectories, 2);
  assert.equal(phoneAdapter.folders.has('docs'), false);
  assert.equal(phoneAdapter.folders.has('unrelated-empty'), true);
  assert.equal(phoneAdapter.folders.has('.trash/docs'), true);
  assert.equal(phoneAdapter.folders.has('.trash/docs/sub'), true);
  assert.equal(trashed.has('docs'), true);
  assert.equal(p.scheduler.fullRequested, beforeFullRequested, 'suppressed directory trash events must not request extra full sync');
  assert.equal(timers.filter(t => t.ms !== 30_000).length, beforeTimers, 'suppressed directory trash events must not trigger extra sync');

  // When trashOption is 'none', incremental deletion keeps empty folder safely and populates result.emptyDirectories immediately!
  macAdapter.folders.add('keep-me'); macAdapter.put('keep-me/a.md', 'a');
  await macEngine.sync({ full: true });
  await p.run('sync', false);
  await macAdapter.remove('keep-me/a.md');
  await macEngine.sync({ full: true });
  trashOption = 'none';
  const blockedResult = await p.getEngine().sync({
    full: false, dirty: [],
    autoTrashDirectory: (dir, inspect) => p.autoTrashEmptyDirectory(dir, inspect),
  });
  assert.equal(blockedResult.cleanedDirectories, 0);
  assert.equal(phoneAdapter.folders.has('keep-me'), true);
  assert.deepEqual([...blockedResult.emptyDirectories.map(e => e.path)], ['keep-me']);

  // Background pause mid-sync triggers suspend (not error Notice / lastError).
  trashOption = 'local';
  const origList = p.getEngine().remote.listRevisions.bind(p.getEngine().remote);
  p.getEngine().remote.listRevisions = async () => {
    visibility = 'hidden';
    dom.get('visibilitychange')();
    p.drainingUntil = 0; // simulate drain budget expiring
    throw new Error('应用已暂停；返回 Obsidian 前台后重试。');
  };
  notices.length = 0;
  await p.run('sync', false);
  assert.equal(p.lastError, '');
  assert.equal(p.statusMessage, '待回到前台继续');
  assert.equal(p.pausedMidSync, true);
  assert.equal(notices.length, 0);
  p.getEngine().remote.listRevisions = origList;
  p.onunload();
});

test('Phase1: MobileVault recordHash never caches stale hash on same-length concurrent edit during upload', async () => {
  const dav = mockDav({ layout: 'v2' });
  const adapter = new Adapter(Date.now() - 60_000);
  const local = new MobileVault(adapter);
  const state = new MobileState(adapter, local.privateDir, dav.options.url, 'u');
  const remote = new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(dav.options.request) });
  const engine = new SyncEngine({ remote, local, state, device: 'iPhone' });

  adapter.put('race.md', 'aaaa');
  const putBlob = remote.putBlob.bind(remote);
  let raced = false;
  remote.putBlob = async (hash, data) => {
    await putBlob(hash, data);
    if (!raced && hash === digest('aaaa')) {
      raced = true;
      adapter.put('race.md', 'bbbb');
    }
  };
  assert.equal((await engine.sync({ full: true })).uploaded, 1);
  assert.equal(raced, true);
  // Advance wall clock outside the 2s mtime window by making mtime older than 2s ago.
  adapter.mtimes.set('race.md', Date.now() - 10_000);
  assert.equal((await engine.sync({ full: true })).uploaded, 1);
  assert.equal(dav.files.has(dav.v2 + digest('bbbb')[0] + '/' + digest('bbbb') + '.blob'), true);
});

test('Phase1-beta2: mobileRequest times out stalled requests cleanly without unhandled rejections', async () => {
  let lateResolve, lateReject;
  const hungReq = mobileRequest(({ method }) => {
    if (method === 'PROPFIND') {
      return new Promise(resolve => { lateResolve = resolve; });
    }
    return new Promise((_, reject) => { lateReject = reject; });
  }, () => true, { timeoutMs: 25, blobTimeoutMs: 40 });

  const remote = new DavRemote({ url: 'https://example.test/vault/', username: 'u', password: 'p', request: hungReq });
  await assert.rejects(remote.probe(), /WebDAV 请求超时/);
  lateResolve({ status: 207, headers: {}, arrayBuffer: new ArrayBuffer(0) });

  await assert.rejects(hungReq({ url: new URL('https://example.test/vault/test.json'), method: 'GET', headers: {}, limit: 1024 }), /MOBILE_TIMEOUT/);
  lateReject(new Error('late network error'));

  // Fast normal response succeeds cleanly with timeout configured.
  const okReq = mobileRequest(async () => ({ status: 200, headers: {}, arrayBuffer: arrayBuffer('ok') }), () => true, { timeoutMs: 200 });
  const res = await okReq({ url: new URL('https://example.test/vault/ok.json'), method: 'GET', headers: {}, limit: 1024 });
  assert.equal(text(res.body), 'ok');
});

test('Phase1-beta2: _resolveMissingRevisions reports progress, stops workers on error, and preserves partial cache', async () => {
  const dav = mockDav({ layout: 'v2' });
  const seedAdapter = new Adapter();
  const seedLocal = new MobileVault(seedAdapter);
  const seedState = new MobileState(seedAdapter, seedLocal.privateDir, dav.options.url, 'u');
  const seedRemote = new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(dav.options.request) });
  const seedEngine = new SyncEngine({ remote: seedRemote, local: seedLocal, state: seedState, device: 'Mac' });
  for (let i = 0; i < 8; i++) seedAdapter.put(`n-${i}.md`, `body-${i}`);
  assert.equal((await seedEngine.sync({ full: true })).uploaded, 8);

  // Cold mobile client encounters a failure after fetching 3 revisions; other workers stop and partial cache is saved.
  const phoneAdapter = new Adapter();
  const revJsonIds = [...dav.files.keys()].filter(k => k.startsWith(dav.v2) && k.endsWith('.json') && !k.endsWith('format.json'));
  assert.equal(revJsonIds.length, 8);
  let revGets = 0;
  const flakyRequest = async args => {
    const p = new URL(args.url).pathname;
    if (args.method === 'GET' && p.endsWith('.json') && !p.endsWith('format.json') && !p.endsWith('rollback.json')) {
      revGets++;
      if (revGets === 4) return { status: 500, headers: {}, body: bytes(''), arrayBuffer: arrayBuffer('') };
    }
    return dav.options.request(args);
  };
  const progressEvents = [];
  const phone1Local = new MobileVault(phoneAdapter);
  const phone1State = new MobileState(phoneAdapter, phone1Local.privateDir, dav.options.url, 'u');
  const phone1Remote = new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(flakyRequest) });
  const phone1Engine = new SyncEngine({ remote: phone1Remote, local: phone1Local, state: phone1State, device: 'iPhone' });
  await assert.rejects(phone1Engine.sync({ full: true, onProgress: info => progressEvents.push(info) }), /HTTP 500/);
  assert.ok(progressEvents.some(e => e.phase === 'list-revisions' && e.total === 8 && e.done === 0));
  assert.ok(progressEvents.some(e => e.phase === 'list-revisions' && e.total === 8 && e.done >= 1));
  assert.ok(revGets < 8, `expected workers to short-circuit after failure, got ${revGets} GETs`);
  assert.ok(phoneAdapter.files.has(phone1State.revisionCacheFile), 'partial rev-cache.ndjson should be saved on failure');

  // Next cold restart only fetches the remaining uncached revisions!
  dav.calls.length = 0;
  const phone2Local = new MobileVault(phoneAdapter);
  const phone2State = new MobileState(phoneAdapter, phone2Local.privateDir, dav.options.url, 'u');
  const phone2Remote = new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(dav.options.request) });
  const phone2Engine = new SyncEngine({ remote: phone2Remote, local: phone2Local, state: phone2State, device: 'iPhone' });
  const res2 = await phone2Engine.sync({ full: true });
  assert.equal(res2.downloaded, 8);
  const retryRevGets = dav.calls.filter(c => c.method === 'GET' && c.path.endsWith('.json') && !c.path.endsWith('format.json') && !c.path.endsWith('rollback.json')).length;
  assert.ok(retryRevGets >= 1 && retryRevGets <= 5, `expected only remaining revisions fetched on retry, got ${retryRevGets}`);
});

test('Phase1-beta2: ShardedStore emits list-buckets/list-revisions and mobile Notice displays sub-phase progress', async () => {
  const dav = mockDav({ layout: 'v2' });
  const seedAdapter = new Adapter();
  const seedLocal = new MobileVault(seedAdapter);
  const seedState = new MobileState(seedAdapter, seedLocal.privateDir, dav.options.url, 'u');
  const seedRemote = new AdaptiveDavRemote({ ...dav.options, request: mobileRequest(dav.options.request) });
  const seedEngine = new SyncEngine({ remote: seedRemote, local: seedLocal, state: seedState, device: 'Mac' });
  for (let i = 0; i < 6; i++) seedAdapter.put(`doc-${i}.md`, `content-${i}`);
  await seedEngine.sync({ full: true });

  const noticeMessages = [];
  const element = () => ({ setText() {}, setAttribute() {}, addEventListener() {} });
  class Plugin {
    async loadData() { return { url: dav.options.url, username: 'u', secret: 'sec', device: 'iPhone', auto: false }; }
    async saveData() {}
    addStatusBarItem() { return element(); } addRibbonIcon() {}
    addSettingTab() {} addCommand() {}
    registerEvent() {} registerDomEvent() {}
  }
  const host = {
    Plugin,
    PluginSettingTab: class {},
    Modal: class { constructor() { this.titleEl = element(); this.contentEl = { createEl() { return element(); }, empty() {} }; } open() {} close() {} },
    Setting: class { addButton() { return this; } },
    SecretComponent: class {},
    Notice: class {
      constructor(m) { noticeMessages.push(m); }
      setMessage(m) { noticeMessages.push(m); }
      hide() {}
    },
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

  const phoneAdapter = new Adapter();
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
  await p.run('sync', true);

  assert.ok(noticeMessages.some(m => /^WebDAV：正在检查远端目录 \d+\/16…$/.test(m)), 'expected list-buckets progress in Notice: ' + JSON.stringify(noticeMessages));
  assert.ok(noticeMessages.some(m => /^WebDAV：正在同步历史版本 \d+\/6…$/.test(m)), 'expected list-revisions progress in Notice: ' + JSON.stringify(noticeMessages));
  p.onunload();
});

