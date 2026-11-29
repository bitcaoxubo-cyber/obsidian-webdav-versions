// Generated from src/ by scripts/build.js
const factories = {
"accel":function(module,exports,require){
'use strict';

const { bytes, sha256 } = require('./bytes');
const { validateRevision } = require('./protocol');
const { PROPFIND_MINIMAL, PROPFIND_OBJECTS } = require('./dav');

const ACCEL_NAMESPACE = 'obsidian-webdav-versions-accel';
const FEED_LIMIT = 4 * 1024 * 1024;
const SNAPSHOT_LIMIT = 16 * 1024 * 1024;
const REV_LIMIT = 1024 * 1024;
const MAX_FEED_ENTRIES = 5000;
const SNAPSHOT_MIN_REVS = 20;
const SNAPSHOT_DELTA_REVS = 50;
const FEED_NAME = /^feed-([a-f0-9]{64})\.ndjson$/;
const SNAP_NAME = /^snap-([a-f0-9]{64})\.ndjson$/;
const HASH = /^[a-f0-9]{64}$/;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const utf8 = data => new TextDecoder('utf-8', { fatal: true }).decode(bytes(data));

async function parallel(items, action, count = 4) {
  let next = 0, error;
  await Promise.all(Array.from({ length: Math.min(count, items.length) }, async () => {
    while (!error && next < items.length) {
      const item = items[next++];
      try { await action(item); } catch (e) { error ||= e; }
    }
  }));
  if (error) throw error;
}

function encodeFeed(revisions, blobSizes, layout) {
  if (!['v1', 'v2'].includes(layout)) throw new Error('Invalid layout');
  if (!Array.isArray(revisions) || !revisions.length) throw new Error('Feed requires at least one revision');
  const validatedRevs = revisions.map(rev => validateRevision(rev));
  const blobs = {};
  const entries = blobSizes instanceof Map ? [...blobSizes.entries()] : Object.entries(blobSizes || {});
  entries.sort((a, b) => compare(a[0], b[0]));
  for (const [id, size] of entries) {
    if (!HASH.test(id) || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid feed blob size');
    blobs[id] = size;
  }
  const header = JSON.stringify({ type: 'feed', version: 1, layout, blobs });
  const lines = [header, ...validatedRevs.map(rev => JSON.stringify(rev))];
  return bytes(lines.join('\n') + '\n');
}

async function parseFeed(data, expectedHash, expectedLayout) {
  if (!HASH.test(expectedHash)) throw new Error('Invalid feed hash');
  const raw = bytes(data);
  if (await sha256(raw) !== expectedHash) throw new Error('Feed checksum mismatch');
  const lines = utf8(raw).split('\n').filter(Boolean);
  if (lines.length < 2) throw new Error('Empty feed');
  const header = JSON.parse(lines[0]);
  if (!header || typeof header !== 'object' || Array.isArray(header) ||
      Object.keys(header).sort().join(',') !== 'blobs,layout,type,version' ||
      header.type !== 'feed' || header.version !== 1 || header.layout !== expectedLayout ||
      !header.blobs || typeof header.blobs !== 'object' || Array.isArray(header.blobs)) {
    throw new Error('Invalid feed header');
  }
  const blobSizes = new Map();
  for (const [id, size] of Object.entries(header.blobs)) {
    if (!HASH.test(id) || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid feed blob entry');
    blobSizes.set(id, size);
  }
  const revisions = [];
  for (const line of lines.slice(1)) {
    revisions.push(validateRevision(JSON.parse(line)));
  }
  return { revisions, blobSizes };
}

function encodeSnapshot(revisions, coveredFeeds, layout) {
  if (!['v1', 'v2'].includes(layout)) throw new Error('Invalid layout');
  if (!Array.isArray(revisions)) throw new Error('Snapshot requires revision array');
  const sorted = revisions.map(rev => validateRevision(rev)).sort((a, b) => compare(a.id, b.id));
  const covered = [...(coveredFeeds || [])].filter(h => HASH.test(h)).sort(compare);
  const header = JSON.stringify({ type: 'snapshot', version: 1, layout, count: sorted.length, coveredFeeds: covered });
  const lines = [header, ...sorted.map(rev => JSON.stringify(rev))];
  return bytes(lines.join('\n') + '\n');
}

async function parseSnapshot(data, expectedHash, expectedLayout) {
  if (!HASH.test(expectedHash)) throw new Error('Invalid snapshot hash');
  const raw = bytes(data);
  if (await sha256(raw) !== expectedHash) throw new Error('Snapshot checksum mismatch');
  const lines = utf8(raw).split('\n').filter(Boolean);
  if (!lines.length) throw new Error('Empty snapshot');
  const header = JSON.parse(lines[0]);
  if (!header || typeof header !== 'object' || Array.isArray(header) ||
      Object.keys(header).sort().join(',') !== 'count,coveredFeeds,layout,type,version' ||
      header.type !== 'snapshot' || header.version !== 1 || header.layout !== expectedLayout ||
      !Number.isSafeInteger(header.count) || header.count < 0 || !Array.isArray(header.coveredFeeds)) {
    throw new Error('Invalid snapshot header');
  }
  const coveredFeeds = [];
  for (const h of header.coveredFeeds) {
    if (typeof h !== 'string' || !HASH.test(h)) throw new Error('Invalid covered feed hash');
    coveredFeeds.push(h);
  }
  if (lines.length - 1 !== header.count) throw new Error('Snapshot revision count mismatch');
  const revisions = [];
  for (const line of lines.slice(1)) {
    revisions.push(validateRevision(JSON.parse(line)));
  }
  return { revisions, coveredFeeds };
}

async function ensureCollection(remote, url) {
  if (await remote.propfind(url, 0, true, PROPFIND_MINIMAL) !== null) return;
  const r = await remote.call('MKCOL', url, {}, undefined, REV_LIMIT);
  if (![200, 201, 204, 405].includes(r.status)) throw new Error(`MKCOL HTTP ${r.status}`);
  await remote.propfind(url, 0, false, PROPFIND_MINIMAL);
}

class AccelStore {
  constructor(adaptiveRemote) {
    this.remote = adaptiveRemote;
    this.transport = adaptiveRemote.legacy;
    this.folder = new URL(ACCEL_NAMESPACE + '/', this.transport.base);
    this.feedsDir = new URL('feeds/', this.folder);
    this.snapshotsDir = new URL('snapshots/', this.folder);
    this.stateStore = null;
    this.seenFeeds = new Set();
    this.stateLoaded = false;
    this.stateDirty = false;
    this.dirsEnsured = false;
    this.creating = null;
    this.lastSnapshotCount = 0;
  }

  attachState(store) {
    this.stateStore = store;
  }

  async _ensureState() {
    if (!this.stateStore || this.stateLoaded) return;
    this.stateLoaded = true;
    try {
      const row = await this.stateStore.loadAccelState();
      if (row && row.version === 1 && Array.isArray(row.seenFeeds)) {
        for (const h of row.seenFeeds) {
          if (typeof h === 'string' && HASH.test(h)) this.seenFeeds.add(h);
        }
      }
    } catch {}
  }

  async flushState() {
    if (!this.stateStore || !this.stateDirty) return;
    try {
      await this.stateStore.saveAccelState({ version: 1, seenFeeds: [...this.seenFeeds] });
      this.stateDirty = false;
    } catch {}
  }

  markFeedsSeen(hashes) {
    for (const h of hashes || []) {
      if (typeof h === 'string' && HASH.test(h) && !this.seenFeeds.has(h)) {
        this.seenFeeds.add(h);
        this.stateDirty = true;
      }
    }
  }

  async ensureDirs() {
    if (this.dirsEnsured) return;
    const creating = this.creating ||= (async () => {
      await ensureCollection(this.transport, this.folder);
      await ensureCollection(this.transport, this.feedsDir);
      await ensureCollection(this.transport, this.snapshotsDir);
      this.dirsEnsured = true;
    })();
    try { await creating; }
    finally { if (this.creating === creating) this.creating = null; }
  }

  async fetchNewFeeds(layout) {
    try {
      await this._ensureState();
      const listed = await this.transport.propfind(this.feedsDir, 1, true, PROPFIND_MINIMAL);
      if (listed === null) {
        return { missing: true, revisions: [], blobSizes: new Map(), newFeedHashes: [] };
      }
      if (listed.size >= MAX_FEED_ENTRIES) return null;
      const hashes = [];
      for (const [name, isDir] of listed) {
        const m = FEED_NAME.exec(name);
        if (isDir || !m) return null;
        hashes.push(m[1]);
      }
      const toFetch = hashes.filter(h => !this.seenFeeds.has(h));
      if (!toFetch.length) return { missing: false, revisions: [], blobSizes: new Map(), newFeedHashes: [] };
      const parsedByHash = new Map();
      await parallel(toFetch, async h => {
        const data = await this.transport.read(new URL('feed-' + h + '.ndjson', this.feedsDir), FEED_LIMIT);
        parsedByHash.set(h, await parseFeed(data, h, layout));
      }, 4);
      const revisions = [];
      const blobSizes = new Map();
      for (const h of toFetch) {
        const item = parsedByHash.get(h);
        revisions.push(...item.revisions);
        for (const [blob, size] of item.blobSizes) blobSizes.set(blob, size);
      }
      return { missing: false, revisions, blobSizes, newFeedHashes: toFetch };
    } catch {
      return null;
    }
  }

  async publishFeed(revisions, blobSizes, layout) {
    if (!Array.isArray(revisions) || !revisions.length) return;
    try {
      await this._ensureState();
      const payload = encodeFeed(revisions, blobSizes, layout);
      if (payload.byteLength > FEED_LIMIT) return;
      const hash = await sha256(payload);
      await this.ensureDirs();
      const url = new URL('feed-' + hash + '.ndjson', this.feedsDir);
      const r = await this.transport.call('PUT', url, { 'If-None-Match': '*', 'Content-Type': 'application/x-ndjson' }, payload, REV_LIMIT);
      if ([200, 201, 204, 412].includes(r.status)) {
        this.markFeedsSeen([hash]);
      }
    } catch {}
  }

  async loadSnapshotRevisions(neededIds, layout, onProgress = null) {
    try {
      await this._ensureState();
      const listed = await this.transport.propfind(this.snapshotsDir, 1, true, PROPFIND_OBJECTS);
      if (listed === null || !listed.size) return null;
      const candidates = [];
      for (const [name, isDir] of listed) {
        const m = SNAP_NAME.exec(name);
        if (isDir || !m) continue;
        const size = listed.meta?.get(name)?.size;
        if (Number.isSafeInteger(size) && size > SNAPSHOT_LIMIT) continue;
        candidates.push({ name, hash: m[1], size: Number.isSafeInteger(size) ? size : 0 });
      }
      if (!candidates.length) return null;
      candidates.sort((a, b) => (b.size - a.size) || compare(b.name, a.name));
      const pick = candidates[0];
      onProgress?.({ phase: 'list-snapshot' });
      const data = await this.transport.read(new URL(pick.name, this.snapshotsDir), SNAPSHOT_LIMIT);
      const parsed = await parseSnapshot(data, pick.hash, layout);
      this.lastSnapshotCount = Math.max(this.lastSnapshotCount, parsed.revisions.length);
      this.markFeedsSeen(parsed.coveredFeeds);
      return {
        revisions: parsed.revisions.filter(r => neededIds.has(r.id)),
        allCount: parsed.revisions.length,
      };
    } catch {
      return null;
    }
  }

  async maybePublishSnapshot(revisions, layout) {
    try {
      if (!Array.isArray(revisions) || revisions.length < SNAPSHOT_MIN_REVS) return;
      if (this.lastSnapshotCount > 0 && revisions.length - this.lastSnapshotCount < SNAPSHOT_DELTA_REVS) return;
      await this._ensureState();
      const payload = encodeSnapshot(revisions, this.seenFeeds, layout);
      if (payload.byteLength > SNAPSHOT_LIMIT) return;
      if (this.lastSnapshotCount === 0) {
        const listed = await this.transport.propfind(this.snapshotsDir, 1, true, PROPFIND_OBJECTS);
        if (listed) {
          for (const [name, isDir] of listed) {
            if (isDir || !SNAP_NAME.test(name)) continue;
            const size = listed.meta?.get(name)?.size;
            if (Number.isSafeInteger(size) && size >= payload.byteLength * 0.9) {
              this.lastSnapshotCount = revisions.length;
              return;
            }
          }
        }
      }
      await this.ensureDirs();
      const hash = await sha256(payload);
      const url = new URL('snap-' + hash + '.ndjson', this.snapshotsDir);
      const r = await this.transport.call('PUT', url, { 'If-None-Match': '*', 'Content-Type': 'application/x-ndjson' }, payload, REV_LIMIT);
      if ([200, 201, 204, 412].includes(r.status)) {
        this.lastSnapshotCount = revisions.length;
      }
    } catch {}
  }
}

module.exports = {
  ACCEL_NAMESPACE,
  FEED_LIMIT,
  SNAPSHOT_LIMIT,
  AccelStore,
  encodeFeed,
  parseFeed,
  encodeSnapshot,
  parseSnapshot,
};

},
"bytes":function(module,exports,require){
'use strict';

// Portable byte operations. No Buffer, Node or Electron globals on mobile.
const encoder = new TextEncoder();
function bytes(value) {
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('Expected text or bytes');
}
const byteLength = text => encoder.encode(text).length;
const text = value => new TextDecoder('utf-8', { fatal: true }).decode(value);
function arrayBuffer(value) { const b = bytes(value); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
function base64(value) {
  const b = bytes(value); let out = '';
  for (let i = 0; i < b.length; i += 8192) out += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(out);
}
function fromBase64(value) { return Uint8Array.from(atob(value), ch => ch.charCodeAt(0)); }
function randomUUID() {
  const c = globalThis.crypto;
  if (!c?.getRandomValues) throw new Error('此环境缺少安全随机数；请更新 Obsidian。');
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const h = [...b].map(n => n.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}

// SHA-256 (FIPS 180-4), incremental compression without duplicating an attachment.
// Synchronous so revision IDs and the existing v1 protocol remain byte-for-byte compatible.
const K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
]);
const rotr = (x, n) => (x >>> n) | (x << (32 - n));
function digest(value) {
  const data = bytes(value);
  const h = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
  const w = new Uint32Array(64);
  function block(b, offset) {
    for (let i = 0; i < 16; i++) { const p = offset + i * 4; w[i] = (b[p]<<24)|(b[p+1]<<16)|(b[p+2]<<8)|b[p+3]; }
    for (let i = 16; i < 64; i++) {
      const x = w[i-15], y = w[i-2];
      w[i] = (w[i-16] + (rotr(x,7)^rotr(x,18)^(x>>>3)) + w[i-7] + (rotr(y,17)^rotr(y,19)^(y>>>10))) >>> 0;
    }
    let [a,b0,c,d,e,f,g,h0] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (h0 + (rotr(e,6)^rotr(e,11)^rotr(e,25)) + ((e&f)^(~e&g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a,2)^rotr(a,13)^rotr(a,22)) + ((a&b0)^(a&c)^(b0&c))) >>> 0;
      h0=g; g=f; f=e; e=(d+t1)>>>0; d=c; c=b0; b0=a; a=(t1+t2)>>>0;
    }
    for (const [i, n] of [a,b0,c,d,e,f,g,h0].entries()) h[i] = (h[i] + n) >>> 0;
  }
  const full = data.length - data.length % 64;
  for (let i = 0; i < full; i += 64) block(data, i);
  const tail = new Uint8Array(data.length % 64 < 56 ? 64 : 128);
  tail.set(data.subarray(full)); tail[data.length % 64] = 128;
  const view = new DataView(tail.buffer);
  view.setUint32(tail.length-8, Math.floor(data.length / 0x20000000));
  view.setUint32(tail.length-4, (data.length * 8) >>> 0);
  block(tail,0); if (tail.length === 128) block(tail,64);
  return [...h].map(n => n.toString(16).padStart(8,'0')).join('');
}
// Large content hashes run in the host's asynchronous native crypto implementation.
// Revision identifiers retain digest(), preserving the protocol's synchronous API.
async function sha256(value) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle?.digest) return module.exports.digest(value);
  const result = await subtle.digest('SHA-256', bytes(value));
  return [...new Uint8Array(result)].map(n => n.toString(16).padStart(2, '0')).join('');
}
module.exports = { bytes, text, byteLength, arrayBuffer, base64, fromBase64, randomUUID, digest, sha256 };

},
"confirmations":function(module,exports,require){
'use strict';

function groups(result) {
  const c = result?.confirmations || {};
  return { staleCopies: c.staleCopies || result?.staleCopies || [],
    deletionConflicts: c.deletionConflicts || [], staleConflicts: c.staleConflicts || [] };
}
function confirmationKeys(result) {
  const keys = new Set();
  for (const [kind, entries] of Object.entries(groups(result))) {
    for (const e of entries) keys.add(JSON.stringify([kind, e.path, e.hash || null, e.tips,
      e.files?.map(f => [f.physical, f.hash]), e.selected || null]));
  }
  return keys;
}
function confirmationCount(result) {
  return new Set(Object.values(groups(result)).flat().map(e => e.path)).size;
}
const decision = (kind, entry, selected) => ({ kind, entry, ...(selected ? { selected } : {}) });

function createConfirmationModal({ Modal, Notice, Setting }) {
  return class ConfirmationModal extends Modal {
    constructor(plugin) { super(plugin.app); this.plugin = plugin; this.result = plugin.result; }
    onOpen() { this.render(); }
    onClose() { if (this.plugin.confirmationModal === this) this.plugin.confirmationModal = null; }
    setResult(result) { this.result = result; this.render(); }
    async execute(actions) {
      if (this.plugin.busy) { new Notice('正在同步，请等待完成后再确认。'); return; }
      if (!this.plugin.canRunDecisions(actions)) return;
      this.close();
      await this.plugin.run('decide', true, actions);
    }
    confirmBatch(label, actions, deleting = false) {
      if (!actions.length) return;
      this.contentEl.empty();
      this.contentEl.createEl('p', { text: deleting
        ? `将处理 ${actions.length} 个笔记，删除 ${actions.reduce((n, a) => n + (a.entry.files?.length || 1), 0)} 个本地文件，可在所选回收站恢复。内容或同步状态已变化的条目会跳过。`
        : `将处理 ${actions.length} 个笔记。内容或同步状态已变化的条目会跳过。` });
      new Setting(this.contentEl)
        .addButton(b => b.setButtonText('返回').onClick(() => this.render()))
        .addButton(b => b.setButtonText(label).setCta().onClick(() => this.execute(actions)));
    }
    async executeDirectories(entries, keep = false) {
      if (this.plugin.busy) { new Notice('正在同步，请等待完成后再确认。'); return; }
      this.close(); await this.plugin.runDirectories(entries.map(e => e.path), keep);
    }
    confirmDirectories(entries) {
      this.contentEl.empty();
      this.contentEl.createEl('p', { text: `将清理 ${entries.length} 个空文件夹。只删除空文件夹，不删除任何笔记。目录内容或同步状态已变化时会跳过；手机及含 .DS_Store 的目录会移入回收站。` });
      new Setting(this.contentEl)
        .addButton(b => b.setButtonText('返回').onClick(() => this.render()))
        .addButton(b => b.setButtonText('确认清理空文件夹').setCta().onClick(() => this.executeDirectories(entries)));
    }
    async openFile(name) {
      const file = this.app.vault.getAbstractFileByPath(name);
      if (file) { this.close(); await this.app.workspace.getLeaf(false).openFile(file); }
    }
    render() {
      this.titleEl.setText('同步确认');
      this.contentEl.empty();
      if (!this.result) { this.contentEl.createEl('p', { text: '先运行一次同步以读取当前状态。' }); return; }
      const { staleCopies, deletionConflicts, staleConflicts } = groups(this.result);
      const classified = new Set([...deletionConflicts, ...staleConflicts].map(e => e.path));
      if (staleCopies.length) {
        this.contentEl.createEl('h3', { text: `本机的旧副本 · ${staleCopies.length}` });
        this.contentEl.createEl('p', { text: '其他设备已删除这些文件，本机仍留有内容相同的旧副本。请选择移入回收站，或保留并重新同步。' });
        new Setting(this.contentEl)
          .addButton(b => b.setButtonText('全部删除本机副本').onClick(() => this.confirmBatch('确认删除本机副本', staleCopies.map(e => decision('stale-delete', e)), true)))
          .addButton(b => b.setButtonText('全部保留').onClick(() => this.confirmBatch('确认全部保留', staleCopies.map(e => decision('stale-keep', e)))));
        for (const entry of staleCopies) new Setting(this.contentEl).setName(entry.path)
          .addButton(b => b.setButtonText('删除本机副本').onClick(() => this.execute([decision('stale-delete', entry)])))
          .addButton(b => b.setButtonText('保留并重新同步').onClick(() => this.execute([decision('stale-keep', entry)])));
      }
      if (deletionConflicts.length) {
        this.contentEl.createEl('h3', { text: `删除冲突 · ${deletionConflicts.length}` });
        const unchanged = deletionConflicts.filter(e => e.unchanged);
        if (unchanged.length) new Setting(this.contentEl)
          .addButton(b => b.setButtonText(`删除内容未变的 ${unchanged.length} 个`).onClick(() => this.confirmBatch('确认删除内容未变的文件', unchanged.map(e => decision('conflict-delete', e)), true)));
        for (const entry of deletionConflicts) {
          const row = new Setting(this.contentEl).setName(entry.path)
            .setDesc(`${(entry.devices || []).join('、')} · ${entry.unchanged ? '内容与删除前相同' : '删除后有改动'}`)
            .addButton(b => b.setButtonText('删除').onClick(() => this.execute([decision('conflict-delete', entry)])));
          if (entry.files.length === 1) row.addButton(b => b.setButtonText('保留').onClick(() => this.execute([decision('resolve', entry, entry.files[0].physical)])));
          else for (const f of entry.files) new Setting(this.contentEl).setName(f.physical)
            .addButton(b => b.setButtonText('打开').onClick(() => this.openFile(f.physical)))
            .addButton(b => b.setButtonText('保留此版本').onClick(() => this.execute([decision('resolve', entry, f.physical)])));
        }
      }
      if (staleConflicts.length) {
        this.contentEl.createEl('h3', { text: `旧版本冲突 · ${staleConflicts.length}` });
        new Setting(this.contentEl).addButton(b => b.setButtonText('全部采用较新版本')
          .onClick(() => this.confirmBatch('确认采用较新版本', staleConflicts.map(e => decision('resolve', e, e.selected)))));
        for (const entry of staleConflicts) new Setting(this.contentEl).setName(entry.path).setDesc('较新版本：' + entry.selected)
          .addButton(b => b.setButtonText('采用较新版本').onClick(() => this.execute([decision('resolve', entry, entry.selected)])));
      }
      const empty = this.result.emptyDirectories || [];
      if (empty.length) {
        this.contentEl.createEl('h3', { text: `空文件夹 · ${empty.length}` });
        new Setting(this.contentEl)
          .addButton(b => b.setButtonText('全部清理').onClick(() => this.confirmDirectories(empty)))
          .addButton(b => b.setButtonText('全部保留').onClick(() => this.executeDirectories(empty, true)));
        for (const entry of empty) new Setting(this.contentEl).setName(entry.path)
          .setDesc(`包含 ${entry.subdirectoryCount} 个子文件夹${entry.containsDSStore ? ' · 含 .DS_Store' : ''}`)
          .addButton(b => b.setButtonText('清理').onClick(() => this.executeDirectories([entry])))
          .addButton(b => b.setButtonText('保留').onClick(() => this.executeDirectories([entry], true)));
      }
      const other = (this.result.conflictPaths || []).filter(p => !classified.has(p));
      const deferred = this.result.deferredPaths || [];
      if (other.length) {
        this.contentEl.createEl('h3', { text: '其他冲突' });
        this.contentEl.createEl('p', { text: '请比较正文与冲突副本，打开要保留的版本，运行“采用当前文件解决冲突”。' });
        for (const name of other) new Setting(this.contentEl).setName(name).addButton(b => b.setButtonText('打开正文').onClick(() => this.openFile(name)));
      }
      if (deferred.length) this.contentEl.createEl('h3', { text: '等待同步' });
      for (const name of deferred) this.contentEl.createEl('p', { text: name });
      if (!confirmationCount(this.result) && !other.length && !deferred.length && !empty.length) this.contentEl.createEl('p', { text: '最近一次同步没有需要确认或等待处理的文件。' });
    }
  };
}

module.exports = { createConfirmationModal, confirmationKeys, confirmationCount };

},
"dav":function(module,exports,require){
// Adapted from the Basic authentication and Depth:0/1 PROPFIND workflow in
// leopard530/obsidian-sync-webdav. Immutable storage, integrity checks, strict
// multistatus handling and the non-redirecting HTTPS transport are new.
'use strict';
const { bytes, base64, sha256 } = require('./bytes');
const sax = require('./vendor/sax');
const { validateRevision } = require('./protocol');

const NAMESPACE = 'obsidian-webdav-versions-v1';
const HASH = /^[0-9a-f]{64}$/;
const DAV = 'DAV:';
const XML_LIMIT = 32 * 1024 * 1024;
const REV_LIMIT = 1024 * 1024;
const BLOB_LIMIT = 512 * 1024 * 1024;
const PROPFIND_MINIMAL = bytes('<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>');
const PROPFIND_OBJECTS = bytes('<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/></prop></propfind>');
const PROPFIND_BUCKETS = bytes('<propfind xmlns="DAV:"><prop><resourcetype/><getlastmodified/></prop></propfind>');
const OPTIONAL_PROPS = new Set(['getcontentlength', 'getetag', 'getlastmodified']);
const utf8 = data => new TextDecoder('utf-8', { fatal: true }).decode(data);
const xmlError = () => new Error('WebDAV 返回了无效或不完整的目录清单；已停止同步。');
const integrity = () => new Error('WebDAV 对象内容与版本标识不符；已停止同步。');
function checkHash(id) {
  if (typeof id !== 'string' || !HASH.test(id)) throw integrity();
}
function httpError(method, status) {
  return new Error(`WebDAV ${method}：HTTP ${status}。`);
}

// Loaded only on desktop / in Node-based acceptance tools.
const nodeRequest = args => require('./node-request').nodeRequest(args);

function decodedPath(url) {
  const parts = url.pathname.split('/');
  for (let i = 0; i < parts.length; i++) {
    parts[i] = decodeURIComponent(parts[i]);
    if (/[\\/\x00-\x1f\x7f]/u.test(parts[i]) || parts[i] === '..' || parts[i] === '.') throw xmlError();
  }
  return parts.join('/').replace(/\/$/, '');
}
const named = (node, local) => node.uri === DAV && node.local === local;
const children = (node, local) => node.children.filter(it => named(it, local));
function one(node, local) {
  const items = children(node, local);
  if (items.length !== 1) throw xmlError();
  return items[0];
}
function parseStatus(node) {
  const match = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})(?:\s|$)/i.exec(node.text.trim());
  if (!match || node.children.length) throw xmlError();
  return Number(match[1]);
}
function entry(node, base, target) {
  const hrefNode = one(node, 'href');
  const href = hrefNode.text.trim();
  if (!href || hrefNode.children.length || /[\\\x00-\x1f\x7f]/u.test(href)) throw xmlError();
  const listed = new URL(href, target);
  if (listed.origin !== target.origin || listed.username || listed.password || listed.search || listed.hash) throw xmlError();
  const path = decodedPath(listed);
  const self = path === base;
  if (!self && (!path.startsWith(base + '/') || path.slice(base.length + 1).includes('/'))) throw xmlError();
  const direct = children(node, 'status');
  if (direct.length) throw xmlError(); // a PROPFIND response must actually supply our property
  const stats = children(node, 'propstat');
  if (!stats.length || children(node, 'error').length) throw xmlError();
  const types = [];
  let size = null, etag = null, lastModified = null;
  for (const stat of stats) {
    const code = parseStatus(one(stat, 'status'));
    if (children(stat, 'error').length) throw xmlError();
    const prop = one(stat, 'prop');
    if (code === 200) {
      types.push(...children(prop, 'resourcetype'));
      const lengths = children(prop, 'getcontentlength');
      if (lengths.length > 1) throw xmlError();
      if (lengths.length === 1 && !lengths[0].children.length) {
        const raw = lengths[0].text.trim();
        if (/^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) size = Number(raw);
      }
      const etags = children(prop, 'getetag');
      if (etags.length === 1 && !etags[0].children.length) {
        const raw = etags[0].text.trim();
        if (raw) etag = raw;
      }
      const modified = children(prop, 'getlastmodified');
      if (modified.length === 1 && !modified[0].children.length) {
        const raw = modified[0].text.trim();
        if (raw) lastModified = raw;
      }
    } else if (code === 404) {
      if (!prop.children.length || prop.children.some(child => child.uri !== DAV || !OPTIONAL_PROPS.has(child.local))) {
        throw xmlError();
      }
    } else {
      throw xmlError();
    }
  }
  if (types.length !== 1) throw xmlError();
  const collection = children(types[0], 'collection').length > 0;
  if (self && !collection) throw xmlError();
  return { name: self ? '' : path.slice(base.length + 1), collection, size, etag, lastModified };
}

// Retain one parsed response at a time. No regex parsing, external entities,
// DTDs, partial results, silently skipped child errors, or infinite Depth.
function readListing(bytes, target, depth) {
  try {
    const parser = sax.parser(true, { xmlns: true, strictEntities: true });
    const stack = [];
    const base = decodedPath(target);
    const found = new Map();
    const meta = new Map();
    let selfMeta = null;
    let seenRoot = false;
    parser.onerror = () => { throw xmlError(); };
    parser.ondoctype = parser.onsgmldeclaration = () => { throw xmlError(); };
    parser.onopentag = tag => {
      if (stack.length > 32) throw xmlError();
      const node = { uri: tag.uri, local: tag.local, children: [], text: '' };
      if (!stack.length) {
        if (seenRoot || !named(node, 'multistatus')) throw xmlError();
        seenRoot = true;
      } else if (stack.length > 1) stack[stack.length - 1].children.push(node);
      stack.push(node);
    };
    parser.ontext = parser.oncdata = str => {
      if (stack.length > 1) stack[stack.length - 1].text += str;
      else if (str.trim()) throw xmlError();
    };
    parser.onclosetag = () => {
      const node = stack.pop();
      if (stack.length !== 1) return;
      if (named(node, 'response')) {
        const value = entry(node, base, target);
        if (found.has(value.name) || (depth === 0 && value.name !== '')) throw xmlError();
        found.set(value.name, value.collection);
        const info = { collection: value.collection, size: value.size, etag: value.etag, lastModified: value.lastModified };
        if (value.name === '') selfMeta = info;
        else meta.set(value.name, info);
      } else if (!named(node, 'responsedescription') || node.text.trim()) {
        // Includes server-reported limits, errors, and partially namespaced
        // "response" records that would otherwise look like missing files.
        throw xmlError();
      }
    };
    parser.write(utf8(bytes)).close();
    if (!seenRoot || stack.length || !found.has('')) throw xmlError();
    found.delete('');
    found.meta = meta;
    found.selfMeta = selfMeta;
    return found;
  } catch {
    throw xmlError();
  }
}
function checkedRevision(data, id) {
  try {
    const rev = JSON.parse(utf8(data));
    if (rev.id !== id || validateRevision(rev) === false) throw integrity();
    return rev;
  } catch {
    throw integrity();
  }
}

class DavRemote {
  constructor({ url, username = '', password = '', request = nodeRequest, allowInsecureLoopback = false }) {
    let base;
    try {
      base = new URL(url);
      decodedPath(base);
    } catch { throw new Error('WebDAV 文件夹 URL 无效。'); }
    const loopback = ['127.0.0.1', '[::1]'].includes(base.hostname);
    if (base.protocol !== 'https:' && !(allowInsecureLoopback && loopback && base.protocol === 'http:')) {
      throw new Error('WebDAV 必须使用可信 HTTPS。');
    }
    if (base.username || base.password || base.search || base.hash) throw new Error('WebDAV URL 不可含凭据、查询或片段。');
    if (typeof username !== 'string' || typeof password !== 'string' || /[:\x00-\x1f\x7f]/u.test(username)) throw new Error('WebDAV 账号格式无效。');
    base.pathname = base.pathname.replace(/\/*$/, '/');
    this.base = base;
    this.folder = new URL(NAMESPACE + '/', base);
    this.request = request;
    this.auth = username || password ? 'Basic ' + base64(username + ':' + password) : '';
    this.revisions = new Map();
    this.verifiedBlobs = new Set();
    this.objectInventory = null; // null means no complete directory inventory yet.
    this.confirmedPuts = new Set();
    this.uncertainPuts = new Set();
    this.created = false;
    this.blobPreflights = new Map();
    this.objectSizes = new Map();
    this.revisionCacheStore = null;
    this.cachedRevisions = new Map();
    this.revisionCacheLoaded = false;
    this.revisionCacheDirty = false;
    this.revisionCacheVersion = 0;
    this._flushingRevisionCache = null;
    this.accel = null;
  }

  attachRevisionCache(store) {
    this.revisionCacheStore = store;
  }

  async _ensureRevisionCache() {
    if (!this.revisionCacheStore || this.revisionCacheLoaded) return;
    this.revisionCacheLoaded = true;
    try {
      const rows = await this.revisionCacheStore.loadRevisionCache();
      if (!Array.isArray(rows)) return;
      for (const rev of rows) {
        try {
          const valid = validateRevision(rev);
          if (!this.cachedRevisions.has(valid.id)) this.cachedRevisions.set(valid.id, valid);
        } catch {}
      }
    } catch {}
  }

  async _resolveMissingRevisions(ids, fetchFn, onProgress = null, layout = 'v1') {
    const missing = ids.filter(id => !this.revisions.has(id));
    let toFetch = [];
    for (const id of missing) {
      const cached = this.cachedRevisions.get(id);
      if (cached) this.revisions.set(id, cached);
      else toFetch.push(id);
    }
    if (!toFetch.length) return;
    if (toFetch.length >= 20 && this.accel) {
      const snap = await this.accel.loadSnapshotRevisions(new Set(toFetch), layout, onProgress);
      if (snap?.revisions?.length) {
        for (const rev of snap.revisions) {
          this.revisions.set(rev.id, rev);
          if (this.revisionCacheStore) {
            this.cachedRevisions.set(rev.id, rev);
            this.revisionCacheDirty = true;
            this.revisionCacheVersion++;
          }
        }
        toFetch = toFetch.filter(id => !this.revisions.has(id));
        if (!toFetch.length) return;
      }
    }
    onProgress?.({ phase: 'list-revisions', done: 0, total: toFetch.length });
    let next = 0, done = 0, error = null, fetchedSinceFlush = 0, lastFlushAt = Date.now();
    try {
      await Promise.all(Array.from({ length: Math.min(4, toFetch.length) }, async () => {
        while (!error && next < toFetch.length) {
          const id = toFetch[next++];
          try {
            const rev = await fetchFn(id);
            this.revisions.set(id, rev);
            if (this.revisionCacheStore) {
              this.cachedRevisions.set(id, rev);
              this.revisionCacheDirty = true;
              this.revisionCacheVersion++;
              fetchedSinceFlush++;
            }
            done++;
            onProgress?.({ phase: 'list-revisions', done, total: toFetch.length });
            if (this.revisionCacheStore && (fetchedSinceFlush >= 200 || (fetchedSinceFlush >= 20 && Date.now() - lastFlushAt >= 5000))) {
              fetchedSinceFlush = 0;
              lastFlushAt = Date.now();
              await this.flushRevisionCache();
            }
          } catch (e) {
            error ||= e;
          }
        }
      }));
      if (error) throw error;
    } finally {
      if (error && this.revisionCacheDirty) await this.flushRevisionCache();
    }
  }

  async flushRevisionCache() {
    if (!this.revisionCacheStore || !this.revisionCacheDirty) return;
    if (this._flushingRevisionCache) return this._flushingRevisionCache;
    this._flushingRevisionCache = (async () => {
      try {
        if (!this.revisionCacheDirty) return;
        const version = this.revisionCacheVersion;
        await this.revisionCacheStore.saveRevisionCache([...this.cachedRevisions.values()]);
        if (this.revisionCacheVersion === version) this.revisionCacheDirty = false;
      } catch {}
      finally {
        this._flushingRevisionCache = null;
      }
    })();
    return this._flushingRevisionCache;
  }

  async hashOf(value) {
    if (this.stats) this.stats.hashBytes += bytes(value).length;
    return sha256(value);
  }

  async call(method, url, headers, body, limit, preflight) {
    if (url.origin !== this.base.origin) throw new Error('已阻止跨站 WebDAV 请求。');
    headers = { 'Accept-Encoding': 'identity', ...headers };
    if (this.auth) headers.Authorization = this.auth;
    if (body !== undefined) headers['Content-Length'] = String(body.length);
    let result;
    try {
      if (this.request.tracksStats) this.request.stats = this.stats;
      else if (this.stats) this.stats.httpRequests++;
      result = await this.request({ method, url, headers, body, limit, preflight });
    } catch (err) {
      // TLS and transport exceptions may contain user information or signed URLs.
      const mobileMessages = {
        MOBILE_PAUSED: '应用已暂停；返回 Obsidian 前台后重试。',
        MOBILE_TIMEOUT: 'WebDAV 请求超时；请检查网络或飞牛连接后重试。',
        MOBILE_TOO_LARGE: '手机单个文件或响应超过 128 MiB；已暂停同步，未将文件当作删除。',
        MOBILE_RANGE_INVALID: '附件分段下载响应不完整或范围不符；请重试。',
        MOBILE_HEAD_REQUIRED: '手机同步需要服务器支持 HEAD 并返回 Content-Length；请检查 WebDAV 直连地址。'
      };
      if (Object.hasOwn(mobileMessages, err?.code)) throw new Error(mobileMessages[err.code]);
      throw new Error(`WebDAV ${method} 传输失败；请检查网络、TLS 证书及响应大小限制。`);
    }
    if (!result || !Number.isInteger(result.status) || !(result.body instanceof Uint8Array) || result.body.length > limit) {
      throw new Error('WebDAV 响应无效或超过大小限制。');
    }
    return result;
  }
  async propfind(url, depth, missingOK = false, body = PROPFIND_MINIMAL) {
    const r = await this.call('PROPFIND', url, { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8' }, body, XML_LIMIT);
    if (missingOK && r.status === 404) return null;
    if (r.status !== 207) throw httpError('PROPFIND', r.status);
    if (r.headers?.link && /rel\s*=\s*["']?next/i.test(String(r.headers.link))) throw xmlError();
    return readListing(r.body, url, depth);
  }
  async probe() {
    await this.propfind(this.base, 0);
    return true;
  }
  async ensureFolder() {
    if (this.created) return;
    const creating = this.creating ||= (async () => {
      await this.probe();
      if (await this.propfind(this.folder, 0, true) === null) {
        const r = await this.call('MKCOL', this.folder, {}, undefined, REV_LIMIT);
        if (![200, 201, 204, 405].includes(r.status)) throw httpError('MKCOL', r.status);
        // 405 can mean "exists" OR "operation not supported".
        await this.propfind(this.folder, 0);
      }
      this.created = true;
    })();
    try { await creating; }
    finally { if (this.creating === creating) this.creating = null; }
  }
  objectURL(id, suffix) {
    checkHash(id);
    return new URL(id + suffix, this.folder);
  }
  async read(url, limit, missingOK = false, preflight) {
    const r = await this.call('GET', url, {}, undefined, limit, preflight);
    if (missingOK && r.status === 404) return null;
    if (r.status !== 200) throw httpError('GET', r.status);
    return r.body;
  }
  rememberObjects(urls, sizes = null) {
    this.objectInventory = new Set(urls);
    // Reuse covers preupload and serial publication in this listing epoch only.
    // Existing objects in a fresh listing must take the usual GET verification.
    this.confirmedPuts.clear();
    this.objectSizes = sizes ? new Map(sizes) : new Map();
  }
  addressedObject(url) {
    const match = /\/([a-f0-9]{64})\.(blob|json)$/.exec(url.pathname);
    return !!match && this.objectURL(match[1], '.' + match[2]).href === url.href;
  }
  async immutable(url, data, type, limit, verify) {
    await this.ensureFolder();
    const addressed = this.addressedObject(url), key = url.href;
    const confirm = () => {
      if (!addressed) return;
      this.confirmedPuts.add(key);
      this.objectInventory?.add(key);
      this.uncertainPuts.delete(key);
    };
    // A verified put can be reused until the next listing (B4 preupload).
    // Marker files are not content-addressed and retain the original read path.
    if (addressed && this.confirmedPuts.has(key)) return;
    if (!addressed || this.objectInventory === null || this.objectInventory.has(key) || this.uncertainPuts.has(key)) {
      const previous = await this.read(url, limit, true);
      if (previous !== null) { await verify(previous); confirm(); return; }
    }
    // Lost responses leave uncertain outcomes: probe before retrying even if
    // the last inventory preceded this attempt.
    if (addressed) this.uncertainPuts.add(key);
    const r = await this.call('PUT', url, { 'If-None-Match': '*', 'Content-Type': type }, data, REV_LIMIT);
    if (![200, 201, 204, 412].includes(r.status)) throw httpError('PUT', r.status);
    // Even 412 can be another honest client writing the same hash. A weak DAV
    // can ignore the precondition. All honest writers use the same content ID.
    await verify(await this.read(url, limit));
    confirm();
  }
  clearBlobPreflights() { this.blobPreflights.clear(); }
  async getBlobSize(id) {
    const url = this.objectURL(id, '.blob');
    if (this.objectSizes.has(url.href)) {
      const size = this.objectSizes.get(url.href);
      const limit = Math.min(BLOB_LIMIT, this.request.blobLimit ?? BLOB_LIMIT);
      if (size > limit) {
        this.clearBlobPreflights();
        throw new Error(this.request.requiresBlobHead ? '手机单个文件或响应超过 128 MiB；已暂停同步。' : '单个附件超过 WebDAV 的 512 MiB 限制。');
      }
      const reservations = this.blobPreflights.get(id) || [];
      reservations.push({ url: url.href, status: 200, headers: { 'content-length': String(size) }, size });
      this.blobPreflights.set(id, reservations);
      return size;
    }
    try {
      const head = await this.call('HEAD', url, {}, undefined, REV_LIMIT);
      const headers = Object.fromEntries(Object.entries(head.headers || {}).map(([k,v]) => [k.toLowerCase(),v]));
      const length = headers['content-length'];
      const size = /^\d+$/.test(length || '') ? Number(length) : NaN;
      if (head.status !== 200 || !Number.isSafeInteger(size) || size < 0) {
        // Desktop previously needed only GET. Missing HEAD support keeps that
        // compatibility, with the engine reserving the full per-file upper bound.
        if (this.request.requiresBlobHead) throw new Error('手机同步需要服务器支持 HEAD 并返回 Content-Length；请检查 WebDAV 直连地址。');
        return null;
      }
      const limit = Math.min(BLOB_LIMIT, this.request.blobLimit ?? BLOB_LIMIT);
      if (size > limit) throw new Error(this.request.requiresBlobHead ? '手机单个文件或响应超过 128 MiB；已暂停同步。' : '单个附件超过 WebDAV 的 512 MiB 限制。');
      const reservations = this.blobPreflights.get(id) || [];
      reservations.push({ url: url.href, status: head.status, headers, size });
      this.blobPreflights.set(id, reservations);
      return size;
    } catch (error) { this.clearBlobPreflights(); throw error; }
  }
  async getBlob(id, expectedSize) {
    if (expectedSize !== undefined && (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > BLOB_LIMIT)) {
      throw new Error('Invalid blob size reservation');
    }
    const reservations = this.blobPreflights.get(id) || [];
    // HEADs for a shared blob can finish out of order. Match the caller's own
    // reservation, and consume only that entry; later batches keep their slots.
    const index = expectedSize === undefined ? 0 : reservations.findIndex(entry => entry.size === expectedSize);
    const preflight = index >= 0 ? reservations.splice(index, 1)[0] : undefined;
    if (!reservations.length) this.blobPreflights.delete(id);
    try {
      const limit = expectedSize ?? preflight?.size ?? BLOB_LIMIT;
      const bytes = await this.read(this.objectURL(id, '.blob'), limit, false, preflight);
      if (preflight && bytes.byteLength !== preflight.size) throw new Error('WebDAV 附件大小与预检不符；已停止同步。');
      if (await this.hashOf(bytes) !== id) throw integrity();
      this.verifiedBlobs.add(id);
      return bytes;
    } catch (error) { this.objectSizes.delete(this.objectURL(id, '.blob').href); this.clearBlobPreflights(); throw error; }
  }
  async putBlob(id, data) {
    checkHash(id);
    const dataBytes = bytes(data);
    if (dataBytes.length > BLOB_LIMIT) throw new Error('单个附件超过 WebDAV 的 512 MiB 限制。');
    if (await this.hashOf(dataBytes) !== id) throw integrity();
    await this.immutable(this.objectURL(id, '.blob'), dataBytes, 'application/octet-stream', BLOB_LIMIT, async got => {
      if (await this.hashOf(got) !== id) throw integrity();
    });
    this.verifiedBlobs.add(id);
  }
  async putRevision(rev) {
    const data = bytes(JSON.stringify(rev));
    checkHash(rev.id);
    if (data.length > REV_LIMIT) throw new Error('版本记录过大。');
    const snapshot = checkedRevision(data, rev.id);
    if (snapshot.blob !== null && !this.verifiedBlobs.has(snapshot.blob)) await this.getBlob(snapshot.blob);
    await this.immutable(this.objectURL(snapshot.id, '.json'), data, 'application/json', REV_LIMIT, got => {
      checkedRevision(got, snapshot.id);
    });
    this.revisions.set(snapshot.id, snapshot);
    if (this.revisionCacheStore && !this.cachedRevisions.has(snapshot.id)) {
      this.cachedRevisions.set(snapshot.id, snapshot);
      this.revisionCacheDirty = true;
      this.revisionCacheVersion++;
    }
  }
  async listRevisions({ onProgress = null } = {}) {
    this.clearBlobPreflights();
    await this._ensureRevisionCache();
    const listing = await this.propfind(this.folder, 1, true, PROPFIND_OBJECTS);
    if (listing === null) {
      if (this.revisions.size || this.created) throw new Error('远端版本目录消失；已停止同步。');
      await this.probe(); // do not mistake an incorrect URL/inaccessible parent for an empty store
      this.rememberObjects([]);
      return [];
    }
    this.created = true;
    if (listing.size >= 10000) throw new Error('WebDAV 单目录清单达到 10000 项，可能被服务器截断；请升级为分目录存储。未清空同步历史。');
    const ids = [];
    for (const [name, collection] of listing) {
      const match = /^([a-f0-9]{64})\.(json|blob)$/.exec(name);
      if (collection || !match) throw new Error('专用 WebDAV 版本目录内存在未知条目；已停止同步。');
      if (match[2] === 'json') ids.push(match[1]);
    }
    const sizes = new Map();
    if (listing.meta) {
      for (const [name, info] of listing.meta) {
        if (!info.collection && Number.isSafeInteger(info.size) && info.size >= 0) {
          sizes.set(new URL(name, this.folder).href, info.size);
        }
      }
    }
    this.rememberObjects([...listing.keys()].map(name => new URL(name, this.folder).href), sizes);
    for (const id of this.revisions.keys()) {
      if (!listing.has(id + '.json')) throw new Error('远端缺少以前确认的版本；已停止同步。');
    }
    await this._resolveMissingRevisions(ids, async id => checkedRevision(await this.read(this.objectURL(id, '.json'), REV_LIMIT), id), onProgress, 'v1');
    const revisions = ids.map(id => this.revisions.get(id));
    for (const rev of revisions) {
      if (rev.blob !== null && !listing.has(rev.blob + '.blob')) throw new Error('远端版本引用的附件缺失；已停止同步。');
    }
    return revisions;
  }
}

module.exports = { DavRemote, NAMESPACE, checkedRevision, PROPFIND_MINIMAL, PROPFIND_OBJECTS, PROPFIND_BUCKETS };

},
"deletion":function(module,exports,require){
'use strict';

// Desktop and mobile use the same Obsidian FileManager.trashFile contract; the
// plugin's minimum supported host is 1.11.4. The method follows trashOption:
// the inspected desktop 1.15.0 implementation routes "none" to vault.delete.
// Its presence or name alone therefore cannot guarantee recoverable deletion.
// This preflight neither changes preferences nor deletes anything. Call it
// immediately before each actual trashFile call, including in a batch.
function assertRecoverableTrash(app) {
  if (typeof app?.fileManager?.trashFile !== 'function') {
    throw new Error('当前 Obsidian 缺少回收站删除接口；请更新到 1.11.4 或更高版本。未执行删除。');
  }
  if (typeof app?.vault?.getConfig !== 'function') {
    throw new Error('无法确认 Obsidian 回收站设置；未执行删除。');
  }
  let option;
  try { option = app.vault.getConfig('trashOption'); }
  catch { throw new Error('无法读取 Obsidian 回收站设置；未执行删除。'); }
  if (option !== 'system' && option !== 'local') {
    throw new Error('请先在 Obsidian 的文件与链接设置中选择系统回收站或 Obsidian 回收站，再确认删除。当前设置不支持可恢复删除。');
  }
  return option;
}

module.exports = { assertRecoverableTrash };

},
"directories":function(module,exports,require){
'use strict';

const parentDirectory = name => name.slice(0, Math.max(0, name.lastIndexOf('/')));
const underDirectory = (name, dir) => name === dir || name.startsWith(dir + '/');
function addParents(name, set) {
  for (let slash = name.lastIndexOf('/'); slash > 0; slash = name.lastIndexOf('/', slash - 1)) set.add(name.slice(0, slash));
}
function directoryRecord() { return { files: new Set(), folders: new Set(), blocked: false }; }
function forgetDirectory(records, dir) {
  if (!records) return;
  for (const name of records.keys()) if (underDirectory(name, dir)) records.delete(name);
  records.get(parentDirectory(dir))?.folders.delete(dir);
}

// Pure calculation over the directory entries already seen by list(). No I/O,
// persistent progress or remote directory objects are needed.
function residualDirectories(records, { history, protectedPaths = [], retained = [], allowDSStore = false }) {
  if (!records) return [];
  const historical = new Set(), protectedDirs = new Set(), eligible = new Map();
  for (const name of history) addParents(name, historical);
  for (const name of protectedPaths) { protectedDirs.add(name); addParents(name, protectedDirs); }
  for (const dir of retained) { protectedDirs.add(dir); addParents(dir, protectedDirs); }
  const ordered = [...records.keys()].filter(Boolean).sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b));
  for (const dir of ordered) {
    const record = records.get(dir);
    if (record.blocked || !historical.has(dir) || protectedDirs.has(dir) || retained.some(p => underDirectory(dir, p))) continue;
    let ds = false, blocked = false, count = 0;
    for (const file of record.files) {
      if (allowDSStore && file === dir + '/.DS_Store') ds = true;
      else { blocked = true; break; }
    }
    if (blocked) continue;
    for (const child of record.folders) {
      const e = eligible.get(child);
      if (!e) { blocked = true; break; }
      count += 1 + e.subdirectoryCount; ds ||= e.containsDSStore;
    }
    if (!blocked) eligible.set(dir, { path: dir, subdirectoryCount: count, containsDSStore: ds });
  }
  return [...eligible.values()].filter(e => !eligible.has(parentDirectory(e.path))).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
module.exports = { parentDirectory, underDirectory, addParents, directoryRecord, forgetDirectory, residualDirectories };

},
"engine":function(module,exports,require){
'use strict';

const { indexRevisions, isConflictPath, makeRevision, project, safePath, validateRevision } = require('./protocol');

const { base64, fromBase64, sha256, randomUUID } = require('./bytes');
const { parallel } = require('./sharded');
const { parentDirectory, underDirectory, directoryRecord, forgetDirectory, residualDirectories } = require('./directories');

const hashOf = async bytes => bytes === null ? null : sha256(bytes);
const sameIds = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);
const MAX_BYTES = 512 * 1024 * 1024;
const counts = () => ({ uploaded: 0, downloaded: 0, deleted: 0, cleanedDirectories: 0, conflicts: 0, deferred: 0,
  conflictPaths: [], deferredPaths: [], stalePaths: [], staleCopies: [],
  confirmations: { staleCopies: [], deletionConflicts: [], staleConflicts: [] },
  appliedDecisions: 0, skippedDecisions: [], trashedFiles: 0, directoryCleanupBlocked: false,
  stats: { durationMs: 0, vaultReads: 0, hashBytes: 0, httpRequests: 0, full: 1, fastRemote: 0 } });

class ConfirmationChanged extends Error {}

// Conflict names are valid physical paths, but are never valid logical note names.
function checkPhysical(path) {
  if (typeof path !== 'string') throw new Error('Invalid physical path');
  safePath(path.replace(/ \(sync-conflict /giu, ' (reserved '));
}

function checkSize(data, physical) {
  if (data !== null && data.byteLength > MAX_BYTES) {
    throw new Error('File exceeds the 512 MiB per-file sync limit: ' + physical);
  }
}

function snapshot(revisions) {
  const rows = [...revisions.values()];
  const index = indexRevisions(rows);
  const view = project(rows, index); // Also validates parent links and filename collisions.
  const byPath = new Map();
  for (const r of rows) {
    if (!byPath.has(r.path)) byPath.set(r.path, []);
    byPath.get(r.path).push(r);
  }
  const tips = new Map();
  const versions = new Map();
  for (const [path, history] of byPath) {
    const ids = [...index.leaves.get(path)].sort();
    tips.set(path, ids);
    const grouped = new Map();
    for (const id of ids) {
      const blob = revisions.get(id).blob;
      if (!grouped.has(blob)) grouped.set(blob, []);
      grouped.get(blob).push(id);
    }
    versions.set(path, grouped);
  }
  const files = new Map();
  for (const [physical, v] of view) {
    files.set(physical, { path: v.path, blob: v.blob, parents: versions.get(v.path).get(v.blob) });
  }
  return { files, tips, versions, byPath };
}

class SyncEngine {
  constructor({ remote, local, state, device, concurrency = 4, retainedDirectories = () => [] }) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new Error('Transfer concurrency must be between 1 and 4');
    this.concurrency = concurrency;
    this.remote = remote;
    this.local = local;
    this.state = state;
    this.device = device;
    this.queue = Promise.resolve();
    this.staleCopies = new Map();
    this.retainedDirectories = retainedDirectories;
    this.emptyDirectories = [];
    if (typeof this.remote.attachRevisionCache === 'function' &&
        typeof this.state.loadRevisionCache === 'function' &&
        typeof this.state.saveRevisionCache === 'function') {
      this.remote.attachRevisionCache(this.state);
    }
    if (typeof this.remote.attachAccelState === 'function' &&
        typeof this.state.loadAccelState === 'function' &&
        typeof this.state.saveAccelState === 'function') {
      this.remote.attachAccelState(this.state);
    }
  }

  sync(options = {}) { return this._enqueue(() => this._run(undefined, options)); }
  resolve(physicalPath) { return this._enqueue(() => this._run(physicalPath)); }
  confirm(actions, callbacks = {}) {
    return this._enqueue(() => {
      if (!Array.isArray(actions)) throw new Error('Expected a list of confirmation actions');
      return this._run(undefined, { full: true, decisions: actions, decisionCallbacks: callbacks });
    });
  }

  cleanDirectories(paths, callbacks = {}) {
    return this._enqueue(async () => {
      if (!Array.isArray(paths) || paths.some(p => typeof p !== 'string')) throw new Error('空文件夹清理请求无效。');
      const selected = [...new Set(paths)];
      // Validate the whole request before performing even one removal.
      for (const dir of selected) this.local.validateDirectory(dir);
      const result = { cleaned: [], skipped: [] };
      for (const dir of selected) {
        const token = callbacks.begin?.(dir);
        try {
          const inspect = async () => {
            const records = await this.local.inspectDirectories(dir);
            return this._residualDirectories(records).some(e => e.path === dir) ? records : null;
          };
          const records = this.directoryContext ? await inspect() : null;
          if (!records) { result.skipped.push(dir); continue; }
          const entry = this._residualDirectories(records).find(e => e.path === dir);
          let cleaned = false;
          if (this.local.syncAppliedDirectoryCleanup && !entry.containsDSStore) {
            cleaned = await this.local.pruneEmptyDirectories(records.keys()) === records.size;
          } else if (callbacks.trash) {
            cleaned = await callbacks.trash(dir, token, inspect);
          }
          if (cleaned) {
            result.cleaned.push(dir); forgetDirectory(this.local.directorySnapshot, dir);
            this.emptyDirectories = this.emptyDirectories.filter(e => !underDirectory(e.path, dir));
          } else result.skipped.push(dir);
        } finally { callbacks.finish?.(token); }
      }
      result.emptyDirectories = this.emptyDirectories;
      return result;
    });
  }

  retainDirectories(paths, save) {
    return this._enqueue(async () => {
      if (!Array.isArray(paths)) throw new Error('空文件夹保留请求无效。');
      for (const dir of paths) this.local.validateDirectory(dir);
      await save(paths);
      this.emptyDirectories = this._residualDirectories(this.local.directorySnapshot);
      return this.emptyDirectories;
    });
  }

  _enqueue(run) {
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }

  _snapshot(s) {
    return { version: 1, known: [...s.known], files: [...s.files],
      reviewed: [...s.reviewed], absent: [...s.absent], pending: s.splitJournal ? null : s.pending,
      ...(s.receiptSupported ? { receiptSequence: s.receiptSequence } : {}) };
  }

  async _save(s) {
    // Serialization happens only at a checkpoint, never for each split journal.
    // Legacy/test state implementations retain their original per-operation save.
    if (!s.splitJournal || s.changed) {
      const snapshot = this._snapshot(s);
      const serialized = JSON.stringify(snapshot);
      if (!s.splitJournal || serialized !== s.savedSnapshot) {
        await this.state.save(snapshot);
        s.savedSnapshot = serialized;
      }
      s.changed = false;
    }
    // The watermark is durable before cleanup starts. A crash during cleanup
    // leaves only stale receipts, which loadReceipts skips on the next start.
    if (s.receiptSupported && s.receiptsNeedCleanup) {
      await this.state.clearReceipts(s.receiptSequence);
      s.receiptsNeedCleanup = false;
    }
    s.sinceCheckpoint = 0;
    s.checkpointAt = Date.now();
  }

  async _beginPending(s) {
    if (s.splitJournal && s.receiptSupported) s.pending.operationId = randomUUID();
    if (s.splitJournal) await this.state.savePending(s.pending);
    else await this._save(s);
  }

  async _finishPending(s) {
    const pending = s.pending;
    s.pending = null;
    if (s.splitJournal) {
      // A storage adapter implementing only the optional pending API cannot
      // discard that journal before the new binding has its own durable record.
      if (!s.receiptSupported || !pending.operationId) await this._save(s);
      await this.state.clearPending();
    } else await this._save(s);
  }

  _validateReceipt(s, entry) {
    if (!entry || !['push', 'apply'].includes(entry.kind) || typeof entry.operationId !== 'string' || !entry.operationId ||
        !Array.isArray(entry.known) || !entry.known.length) throw new Error('Invalid completion receipt');
    checkPhysical(entry.physical);
    for (const id of entry.known) if (!s.revs.has(id)) throw new Error('Completion receipt references missing remote revision: ' + id);
    const next = entry.next;
    if (next !== null) {
      if (!next || typeof next !== 'object') throw new Error('Invalid completion receipt binding');
      safePath(next.path);
      if (!Array.isArray(next.parents) || !next.parents.length || !next.parents.every(id => {
        const r = s.revs.get(id); return r && r.path === next.path && r.blob === next.blob;
      })) throw new Error('Completion receipt binding does not match remote revisions');
    }
    if (entry.absent !== null) {
      const absent = entry.absent;
      if (!absent || typeof absent !== 'object') throw new Error('Invalid completion receipt deletion');
      safePath(absent.path);
      if (entry.physical !== absent.path || next !== null || !Array.isArray(absent.parents) || !absent.parents.length || !absent.parents.every(id => {
        const r = s.revs.get(id); return r && r.path === absent.path && r.blob === null;
      })) throw new Error('Completion receipt deletion does not match remote revisions');
    }
  }

  _applyReceipt(s, entry) {
    this._validateReceipt(s, entry);
    this._bind(s, entry.physical, entry.next);
    if (entry.absent) this._setAbsent(s, entry.absent.path, entry.absent.parents);
    else if (entry.next && entry.physical === entry.next.path) this._setAbsent(s, entry.next.path, null);
    for (const id of entry.known) {
      if (!s.known.has(id)) { s.known.add(id); s.changed = true; }
    }
  }

  async _replayReceipts(s) {
    if (!s.receiptSupported) return;
    const receipts = await this.state.loadReceipts(s.receiptSequence);
    if (s.legacyPending && receipts.length) throw new Error('Legacy pending and completion receipts overlap; retain local-state and stop');
    for (const { sequence, entry } of receipts) {
      if (!Number.isSafeInteger(sequence) || sequence !== s.receiptSequence + 1 || s.completedOperations.has(entry?.operationId)) {
        throw new Error('Invalid completion receipt ordering');
      }
      this._applyReceipt(s, entry);
      s.completedOperations.add(entry.operationId);
      s.receiptSequence = sequence;
      s.changed = true;
    }
    s.receiptsNeedCleanup = true;
  }

  async _completeOperation(s, next, absent, known) {
    if (!s.splitJournal || !s.receiptSupported || !s.pending.operationId) return;
    const entry = { operationId: s.pending.operationId, kind: s.pending.kind, physical: s.pending.physical,
      next, absent, known };
    this._validateReceipt(s, entry);
    const sequence = await this.state.saveReceipt(entry);
    if (sequence !== s.receiptSequence + 1) throw new Error('Unexpected completion receipt sequence');
    s.receiptSequence = sequence;
    s.completedOperations.add(entry.operationId);
    s.changed = true;
    s.receiptsNeedCleanup = true;
  }

  async _checkpointProgress(s) {
    if (!s.splitJournal) return;
    s.sinceCheckpoint++;
    if (s.sinceCheckpoint >= 200 || Date.now() - s.checkpointAt >= 5000) await this._save(s);
  }

  async _open() {
    const disk = await this.state.load();
    if (disk !== null && (!disk || disk.version !== 1 || !Array.isArray(disk.known) ||
        !Array.isArray(disk.files) || !Array.isArray(disk.reviewed))) {
      throw new Error('Invalid sync state; the vault has not been changed');
    }
    const splitSupported = ['loadPending', 'savePending', 'clearPending'].every(name => typeof this.state[name] === 'function');
    const receiptSupported = splitSupported && ['loadReceipts', 'saveReceipt', 'clearReceipts'].every(name => typeof this.state[name] === 'function');
    const receiptSequence = disk?.receiptSequence ?? 0;
    if (!Number.isSafeInteger(receiptSequence) || receiptSequence < 0) throw new Error('Invalid completion receipt watermark');
    const independent = splitSupported ? await this.state.loadPending() : null;
    const embedded = disk?.pending ?? null;
    if (embedded && independent) throw new Error('Both legacy and independent sync journals are present; retain local-state and stop');
    const s = { known: new Set(disk?.known), files: new Map(disk?.files),
      reviewed: new Map(disk?.reviewed), absent: new Map(disk?.absent), pending: embedded || independent,
      revs: new Map(), splitJournal: splitSupported && !embedded, legacyPending: splitSupported && !!embedded,
      changed: disk === null, sinceCheckpoint: 0, checkpointAt: Date.now(),
      receiptSupported, receiptSequence, completedOperations: new Set(), receiptsNeedCleanup: false,
      cleanupPaths: new Set(), appliedDeletions: new Set(),
      publishedRevisions: [], publishedBlobSizes: new Map() };
    s.savedSnapshot = disk === null ? null : JSON.stringify(this._snapshot(s));
    for (const r of await this.remote.listRevisions({ full: this.full, onProgress: this.onProgress, allowFastRemote: this.allowFastRemote })) {
      validateRevision(r);
      s.revs.set(r.id, r);
    }
    for (const id of s.known) {
      if (!s.revs.has(id)) throw new Error('Remote history is incomplete: previously seen revision missing: ' + id);
    }
    const initialSnapshot = snapshot(s.revs);
    s.initialSnapshot = initialSnapshot;
    s.initialRevsCount = s.revs.size;
    s.revsByPath = new Map();
    for (const [path, history] of initialSnapshot.byPath) s.revsByPath.set(path, [...history]);
    for (const [physical, binding] of s.files) {
      checkPhysical(physical);
      safePath(binding.path);
      if (!Array.isArray(binding.parents) || !binding.parents.length || !binding.parents.every(id => {
        const rev = s.revs.get(id);
        return rev && rev.path === binding.path && rev.blob === binding.blob;
      })) throw new Error('Invalid file baseline for ' + physical);
    }
    for (const [path, ids] of s.absent) {
      safePath(path);
      if (!Array.isArray(ids) || !ids.length || !ids.every(id => {
        const r = s.revs.get(id);
        return r && r.path === path && r.blob === null;
      })) throw new Error('Invalid deletion baseline for ' + path);
    }
    // Restore completed local ancestry before recording newly discovered remote
    // history or advancing the checkpoint watermark.
    await this._replayReceipts(s);
    const discovered = s.revs.size !== s.known.size;
    s.known = new Set(s.revs.keys());
    if (discovered) { s.changed = true; await this._save(s); }
    return s;
  }

  _bind(s, physical, binding) {
    const previous = s.files.get(physical);
    if (binding) {
      if (previous && previous.path === binding.path && previous.blob === binding.blob && sameIds(previous.parents, binding.parents)) return false;
      s.files.set(physical, binding);
    } else if (!s.files.delete(physical)) return false;
    s.changed = true;
    return true;
  }

  _setAbsent(s, path, ids) {
    if (ids) {
      if (sameIds(s.absent.get(path) || [], ids)) return;
      s.absent.set(path, ids);
      s.cleanupPaths.add(path);
    } else if (!s.absent.delete(path)) return;
    s.changed = true;
  }

  _rebindDescendant(s, before, physical, base, hash) {
    // A completed operation can outlive the last checkpoint after its separate
    // journal was cleared. Recover only a leaf acknowledging every old parent;
    // matching bytes on an unrelated branch must remain concurrent work.
    for (const id of before.tips.get(base.path) || []) {
      const leaf = s.revs.get(id);
      if (leaf.blob !== hash) continue;
      const needed = new Set(base.parents), visited = new Set(), pending = [id];
      while (pending.length && needed.size) {
        const next = pending.pop();
        if (visited.has(next)) continue;
        visited.add(next); needed.delete(next);
        pending.push(...s.revs.get(next).parents);
      }
      if (needed.size) continue;
      this._bind(s, physical, hash === null ? null : { path: base.path, blob: hash, parents: [id] });
      if (hash === null && physical === base.path) this._setAbsent(s, physical, [id]);
      return true;
    }
    return false;
  }

  async _hash(value) {
    if (value !== null) this.stats.hashBytes += typeof value === 'string' ? new TextEncoder().encode(value).length : value.byteLength;
    return hashOf(value);
  }

  async _read(physical, limit) {
    const data = await this.local.read(physical, limit);
    if (data !== null && !this.local.tracksStats) this.stats.vaultReads++;
    return data;
  }

  async _localHash(physical) {
    return this.local.hash ? this.local.hash(physical) : this._hash(await this._read(physical));
  }

  async _observedHash(physical) {
    if (!this.observed.has(physical)) this.observed.set(physical, await this._localHash(physical));
    return this.observed.get(physical);
  }

  async _ackPush(s, result, { recovering = false } = {}) {
    const { rev, physical, bytes, staged } = s.pending;
    validateRevision(rev);
    checkPhysical(physical);
    let data = null;
    if (rev.blob !== null) {
      if (!staged && typeof bytes !== 'string') throw new Error('Missing staged content for ' + physical);
      data = staged ? await this.state.readStaged(rev.blob) : fromBase64(bytes);
      if (!data || data.byteLength > MAX_BYTES) throw new Error('Missing or oversized staged content for ' + physical);
      if (await this._hash(data) !== rev.blob) throw new Error('Staged content checksum mismatch: ' + physical);
      await this.remote.putBlob(rev.blob, data);
    }
    // A retry always publishes the exact same document and identifier.
    await this.remote.putRevision(rev);
    s.publishedRevisions.push(rev);
    if (rev.blob !== null && data) s.publishedBlobSizes.set(rev.blob, data.byteLength);
    if (!s.revs.has(rev.id) && s.revsByPath) {
      let list = s.revsByPath.get(rev.path);
      if (!list) { list = []; s.revsByPath.set(rev.path, list); }
      list.push(rev);
    }
    s.revs.set(rev.id, rev);
    if (!s.known.has(rev.id)) { s.known.add(rev.id); s.changed = true; }
    this._bind(s, physical, rev.blob === null ? null : { path: rev.path, blob: rev.blob, parents: [rev.id] });
    const absent = physical === rev.path && rev.blob === null ? { path: physical, parents: [rev.id] } : null;
    if (absent) this._setAbsent(s, physical, absent.parents);
    await this._completeOperation(s, rev.blob === null ? null : { path: rev.path, blob: rev.blob, parents: [rev.id] }, absent, [rev.id]);
    await this._finishPending(s);
    if (staged) await this.state.clearStaged(rev.blob);
    if (recovering) this.local.invalidate?.(physical);
    else if (rev.blob !== null && data && this.local.recordHash) await this.local.recordHash(physical, rev.blob, data.byteLength);
    else this.local.invalidate?.(physical);
    result.uploaded++;
    await this._checkpointProgress(s);
  }

  async _push(s, physical, path, parents, data, result) {
    checkSize(data, physical);
    const rev = makeRevision({ path, parents, blob: await this._hash(data), device: this.device });
    // Check that a new conflict, including its generated filename, is representable before publication.
    const pathRevs = s.revsByPath?.get(path) || [...s.revs.values()].filter(r => r.path === path);
    project(pathRevs.concat(rev));
    if (s.reviewed.delete(path)) s.changed = true;
    s.pending = { kind: 'push', physical, rev };
    if (data !== null && this.state.stageBlob && this.state.readStaged && this.state.clearStaged) {
      // Write bytes first. Once the journal is durable, retry needs neither the open editor nor its file.
      await this.state.stageBlob(rev.blob, data);
      s.pending.staged = true;
    } else if (data !== null) {
      s.pending.bytes = base64(data);
    }
    await this._beginPending(s);
    await this._ackPush(s, result);
    this.observed.set(physical, rev.blob);
  }

  async _recover(s, result) {
    if (!s.pending) return;
    if (s.pending.operationId && s.completedOperations.has(s.pending.operationId)) {
      // Completion already has an exact durable baseline. Do not reinterpret an
      // editor change after that completion through the older pending intent.
      const { kind, staged, rev, physical } = s.pending;
      await this._finishPending(s);
      if (kind === 'push' && staged) await this.state.clearStaged(rev.blob);
      this.local.invalidate?.(physical);
      return;
    }
    if (s.pending.kind === 'push') return this._ackPush(s, result, { recovering: true });
    if (s.pending.kind !== 'apply') throw new Error('Unknown sync journal entry');
    const { physical, next } = s.pending;
    checkPhysical(physical);
    const actual = await this._localHash(physical);
    // The local CAS may have completed immediately before the crash. A subsequent user edit
    // does not match the staged result; keep its earlier baseline for conservative capture.
    if (actual === (next?.blob ?? null)) {
      this._bind(s, physical, next);
      const absent = s.pending.absent || null;
      if (absent) this._setAbsent(s, absent.path, absent.parents);
      await this._completeOperation(s, next, absent, s.pending.known || next?.parents || []);
    }
    await this._finishPending(s);
    await this._checkpointProgress(s);
  }

  async _resolve(s, selected, before, result, expected = null) {
    const reject = message => { throw expected ? new ConfirmationChanged(message) : new Error(message); };
    checkPhysical(selected);
    const binding = s.files.get(selected);
    if (!binding) reject('Select a synchronized member of a conflict and sync first');
    const path = binding.path;
    const reviewed = s.reviewed.get(path);
    const tips = before.tips.get(path) || [];
    if (!reviewed || !sameIds(reviewed, tips)) reject('Conflict changed; sync and review all versions first');
    if (before.versions.get(path)?.size < 2) reject('No unresolved conflict for ' + path);
    if (expected && (expected.path !== path || !sameIds(expected.tips, tips))) reject('Confirmation history changed');
    for (const [physical, v] of before.files) {
      if (v.path !== path || physical === selected) continue;
      const data = await this._read(physical);
      if (await this._hash(data) !== v.blob || (expected && this.local.guard && !this.local.guard(physical, data))) {
        reject('Another conflict copy was edited or removed; sync and review it first: ' + physical);
      }
    }
    const data = await this._read(selected);
    if (data === null) reject('Selected conflict file is missing: ' + selected);
    if (expected) {
      const chosen = expected.files.find(file => file.physical === selected);
      if (!chosen || await this._hash(data) !== chosen.hash || (this.local.guard && !this.local.guard(selected, data))) {
        reject('Selected conflict content changed after confirmation: ' + selected);
      }
    }
    await this._push(s, selected, path, tips, data, result);
  }

  _ancestorBlobs(s, ids) {
    const blobs = new Set(), visited = new Set(), pending = ids.flatMap(id => s.revs.get(id).parents);
    while (pending.length) {
      const id = pending.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      const rev = s.revs.get(id);
      if (rev.blob !== null) blobs.add(rev.blob);
      pending.push(...rev.parents);
    }
    return blobs;
  }

  _confirmationGroups(s, view, staleCopies = []) {
    const groups = { staleCopies, deletionConflicts: [], staleConflicts: [] };
    const filesByPath = new Map();
    for (const [physical, binding] of view.files) {
      if (!filesByPath.has(binding.path)) filesByPath.set(binding.path, []);
      filesByPath.get(binding.path).push({ physical, hash: binding.blob });
    }
    for (const [path, versions] of view.versions) {
      if (versions.size < 2) continue;
      const files = (filesByPath.get(path) || []).sort((a, b) => a.physical < b.physical ? -1 : a.physical > b.physical ? 1 : 0);
      const tips = [...view.tips.get(path)];
      const devices = [...new Set(tips.map(id => s.revs.get(id)).filter(rev => rev.blob !== null).map(rev => rev.device))].sort();
      if (versions.has(null)) {
        const prior = this._ancestorBlobs(s, versions.get(null));
        groups.deletionConflicts.push({ path, tips, files, devices,
          unchanged: [...versions.keys()].filter(hash => hash !== null).every(hash => prior.has(hash)),
          selected: files.find(file => file.physical === path)?.physical || files[0]?.physical });
      } else if (versions.size === 2) {
        const [a, b] = [...versions.keys()];
        // Equal-content parallel heads are one displayed version. Any ancestry
        // evidence in the opposite direction makes "newer" ambiguous.
        const aBeforeB = versions.get(b).some(id => this._ancestorBlobs(s, [id]).has(a));
        const bBeforeA = versions.get(a).some(id => this._ancestorBlobs(s, [id]).has(b));
        if (aBeforeB !== bBeforeA) {
          const newer = aBeforeB ? b : a;
          groups.staleConflicts.push({ path, tips, files, devices, selected: files.find(file => file.hash === newer).physical });
        }
      }
    }
    for (const entries of [groups.deletionConflicts, groups.staleConflicts]) entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return groups;
  }

  _sameDecisionFiles(actual, expected) {
    if (!Array.isArray(actual) || actual.length !== expected.length || actual.some(file => !file || typeof file.physical !== 'string')) return false;
    const ordered = [...actual].sort((a, b) => a.physical < b.physical ? -1 : a.physical > b.physical ? 1 : 0);
    return ordered.every((file, index) => file.physical === expected[index].physical && file.hash === expected[index].hash);
  }

  async _decisionFileMatches(physical, hash) {
    this.local.checkActive?.();
    const data = await this._read(physical);
    checkSize(data, physical);
    if (data === null || await this._hash(data) !== hash) {
      this.local.invalidate?.(physical);
      return false;
    }
    return !this.local.guard || this.local.guard(physical, data);
  }

  async _confirm(s, before, actions, callbacks, result) {
    const groups = this._confirmationGroups(s, before);
    const deletions = new Map(groups.deletionConflicts.map(entry => [entry.path, entry]));
    const older = new Map(groups.staleConflicts.map(entry => [entry.path, entry]));
    const prepared = [], seen = new Set();
    const skip = (kind, path, reason) => result.skippedDecisions.push({ kind, path, reason });
    for (const action of actions) {
      const kind = action?.kind, entry = action?.entry, path = entry?.path;
      if (!['stale-delete', 'stale-keep', 'conflict-delete', 'resolve'].includes(kind) || typeof path !== 'string') {
        skip(kind || 'unknown', typeof path === 'string' ? path : null, 'invalid-entry'); continue;
      }
      try { safePath(path); } catch { skip(kind, path, 'invalid-entry'); continue; }
      if (seen.has(path)) { skip(kind, path, 'duplicate'); continue; }
      if (!Array.isArray(entry.tips) || !sameIds(entry.tips, before.tips.get(path) || [])) {
        skip(kind, path, 'remote-changed'); continue;
      }
      let canonical, files, selected;
      if (kind === 'stale-delete' || kind === 'stale-keep') {
        const versions = before.versions.get(path);
        if (s.files.has(path) || s.absent.has(path) || versions?.size !== 1 || !versions.has(null) ||
            typeof entry.hash !== 'string' || !/^[a-f0-9]{64}$/.test(entry.hash) ||
            !(before.byPath.get(path) || []).some(rev => rev.blob === entry.hash)) {
          skip(kind, path, 'baseline-changed'); continue;
        }
        canonical = { path, hash: entry.hash, tips: [...before.tips.get(path)] };
        files = [{ physical: path, hash: entry.hash }];
      } else {
        canonical = deletions.get(path) || (kind === 'resolve' ? older.get(path) : null);
        if (!canonical || !this._sameDecisionFiles(entry.files, canonical.files)) {
          skip(kind, path, 'baseline-changed'); continue;
        }
        files = canonical.files;
        if (files.some(file => { const base = s.files.get(file.physical); return !base || base.path !== path || base.blob !== file.hash; })) {
          skip(kind, path, 'baseline-changed'); continue;
        }
        if (kind === 'resolve') {
          selected = action.selected ?? entry.selected ?? canonical.selected;
          if (!files.some(file => file.physical === selected) || (older.has(path) && selected !== canonical.selected)) {
            skip(kind, path, 'invalid-selection'); continue;
          }
        }
      }
      const deleting = kind === 'stale-delete' || kind === 'conflict-delete';
      if (deleting && (typeof callbacks.canTrash !== 'function' || typeof callbacks.trash !== 'function')) {
        skip(kind, path, 'trash-unavailable'); continue;
      }
      let valid = true;
      for (const file of files) {
        if (!await this._decisionFileMatches(file.physical, file.hash) ||
            (deleting && await callbacks.canTrash(file.physical, file.hash) !== true)) { valid = false; break; }
      }
      if (!valid) { skip(kind, path, 'local-changed'); continue; }
      seen.add(path); prepared.push({ kind, path, entry: canonical, files, selected });
    }

    // A clean incremental poll can discover equal-content heads without yet
    // acknowledging them locally. Fresh byte checks above permit that binding
    // now; persist all such parents before the first recoverable trash call.
    if (prepared.some(action => action.kind === 'conflict-delete')) {
      for (const action of prepared) if (action.kind === 'conflict-delete') {
        for (const file of action.files) this._bind(s, file.physical, before.files.get(file.physical));
      }
      await this._save(s);
    }
    for (const action of prepared) {
      const { kind, path, entry, files, selected } = action;
      this.local.checkActive?.();
      if (kind === 'stale-keep') {
        if (!await this._decisionFileMatches(path, entry.hash)) { skip(kind, path, 'local-changed'); continue; }
        this.keep.add(path);
      } else if (kind === 'resolve') {
        try { await this._resolve(s, selected, before, result, entry); }
        catch (error) {
          if (!(error instanceof ConfirmationChanged)) throw error;
          skip(kind, path, 'local-or-review-changed'); continue;
        }
      } else {
        let applied = true;
        for (const file of files) {
          this.local.checkActive?.();
          const trashed = await callbacks.trash(file.physical, file.hash);
          if (trashed === true) result.trashedFiles++;
          this.local.invalidate?.(file.physical);
          if (trashed !== true || await this._read(file.physical) !== null) { applied = false; break; }
        }
        if (!applied) { skip(kind, path, 'local-changed'); continue; }
      }
      result.appliedDecisions++;
    }
  }

  * _batches(items) {
    const budget = this.local.transferBudget || 128 * 1024 * 1024;
    let batch = [], total = 0;
    for (const item of items) {
      if (batch.length && (batch.length >= this.concurrency || total + item.size > budget)) {
        yield batch; batch = []; total = 0;
      }
      batch.push(item); total += item.size;
      // A single oversized or unknown-size body reserves the whole channel.
      if (item.size > budget) { yield batch; batch = []; total = 0; }
    }
    if (batch.length) yield batch;
  }

  async _recognizeUnbound(s, before, physical, hash) {
    if (hash === null || isConflictPath(physical) || s.absent.has(physical)) return false;
    const history = before.byPath.get(physical);
    if (!history) return false;
    const remote = before.files.get(physical);
    if (remote && hash === remote.blob) {
      if (this._bind(s, physical, remote)) await this._checkpointProgress(s);
      return true;
    }
    const versions = before.versions.get(physical);
    const deleted = versions?.size === 1 && versions.has(null);
    if (deleted && this.keep.has(physical)) return false;
    const earlier = history.filter(revision => revision.blob === hash).map(revision => revision.id).sort();
    if (!earlier.length) return false;
    if (deleted) {
      // Lost local state is not consent to delete an unchanged historical copy,
      // nor evidence of a new edit. Keep it unbound until the user decides.
      this.nextStaleCopies.set(physical, { path: physical, hash, tips: [...before.tips.get(physical)] });
    } else if (this._bind(s, physical, { path: physical, blob: hash, parents: earlier })) {
      await this._checkpointProgress(s);
    }
    return true;
  }

  async _capture(s, before, result, deferred) {
    const changed = new Set([...this.dirty, ...this.keep]);
    // Pending copies have no file binding. Revisit them when the remote target
    // changes, but retain their UI entries on otherwise clean incremental polls.
    if (!this.full) for (const [physical, entry] of this.staleCopies) {
      if (!sameIds(entry.tips, before.tips.get(physical) || [])) changed.add(physical);
    }
    if (this.full) this.onProgress?.({ phase: 'scan' });
    const listed = this.full ? await this.local.list() : [...changed];
    const paths = new Set(this.full ? [...listed, ...s.files.keys()] : listed);
    const sizes = new Map();
    const sizeOf = async name => {
      if (!sizes.has(name)) sizes.set(name, this.local.size ? await this.local.size(name) : undefined);
      const size = sizes.get(name);
      if (size !== undefined && size !== null && (!Number.isSafeInteger(size) || size < 0 || size > MAX_BYTES)) throw new Error('Invalid or oversized local file: ' + name);
      return size;
    };
    // Validate all potential new names before publishing. Keep metadata only;
    // incremental batches of new files must not turn into a whole-vault readAhead.
    const provisional = [];
    for (const name of listed) {
      checkPhysical(name);
      if (!isConflictPath(name) && !before.files.has(name)) {
        if (!this.full) {
          const size = await sizeOf(name);
          if (size === null) continue;
          if (size === undefined) {
            const value = await this._read(name); checkSize(value, name);
            if (value === null) continue;
          }
        }
        provisional.push(makeRevision({ path: name, parents: [], blob: '0'.repeat(64), device: this.device }));
      }
    }
    if (provisional.length) project([...s.revs.values(), ...provisional]);
    const candidates = [];
    for (const physical of paths) {
      this.nextStaleCopies.delete(physical);
      const base = s.files.get(physical);
      if (base && this.local.hash && (this.full || !this.dirty.has(physical)) && await this._observedHash(physical) === base.blob) continue;
      // Only history-bearing, unbound paths need this classification. Ordinary
      // initial uploads keep the original read path and accounting unchanged.
      if (!base && !isConflictPath(physical) && !s.absent.has(physical) && before.byPath.has(physical)) {
        const hash = await this._observedHash(physical);
        if (hash === null || await this._recognizeUnbound(s, before, physical, hash)) continue;
      }
      const size = await sizeOf(physical);
      candidates.push({ physical, base, size: size === undefined ? MAX_BYTES : size === null ? 0 : size });
    }
    let uploadDone = 0;
    const uploadTotal = candidates.length;
    for (const batch of this._batches(candidates)) {
      try {
        await parallel(batch, async row => {
          this.local.checkActive?.();
          row.data = await this._read(row.physical, row.size); checkSize(row.data, row.physical);
          if (row.data !== null && row.data.byteLength > row.size) throw new Error('Local file grew beyond reserved size: ' + row.physical);
          row.hash = await this._hash(row.data);
          this.observed.set(row.physical, row.hash);
        }, this.concurrency);
        const pushes = [];
        for (const row of batch) {
          const { physical, base, hash, data } = row;
          if (base) {
            if (hash !== base.blob) {
              if (s.splitJournal && this._rebindDescendant(s, before, physical, base, hash)) await this._checkpointProgress(s);
              else pushes.push({ ...row, path: base.path, parents: base.parents });
            }
          } else if (data !== null) {
            const remote = before.files.get(physical);
            if (remote && hash === remote.blob) {
              if (this._bind(s, physical, remote)) await this._checkpointProgress(s);
            } else if (isConflictPath(physical)) deferred.add(physical);
            else if (!await this._recognizeUnbound(s, before, physical, hash)) {
              const versions = before.versions.get(physical);
              const keepDeleted = this.keep.has(physical) && versions?.size === 1 && versions.has(null);
              pushes.push({ ...row, path: physical,
                parents: s.absent.get(physical) || (keepDeleted ? before.tips.get(physical) : []) });
            }
          }
        }
        // Content-addressed blobs are safe to pre-upload. Revision publication,
        // journals and acknowledgements below remain strictly serial.
        await parallel(pushes.filter(row => row.data !== null), async row => {
          this.local.checkActive?.();
          await this.remote.putBlob(row.hash, row.data);
        }, this.concurrency);
        for (const row of pushes) {
          this.local.checkActive?.();
          await this._push(s, row.physical, row.path, row.parents, row.data, result);
          row.data = null;
          uploadDone++;
          this.onProgress?.({ phase: 'upload', done: uploadDone, total: uploadTotal });
        }
        uploadDone = Math.min(uploadTotal, uploadDone + (batch.length - pushes.length));
        if (pushes.length) this.onProgress?.({ phase: 'upload', done: uploadDone, total: uploadTotal });
      } finally {
        for (const row of batch) row.data = null;
      }
    }
    await this._save(s);
  }

  async _apply(s, nextView, result, deferred) {
    const paths = new Set([...nextView.files.keys(), ...s.files.keys()]);
    const plans = [];
    for (const physical of paths) {
      if (deferred.has(physical)) continue;
      const old = s.files.get(physical);
      const next = nextView.files.get(physical) || null;
      const expected = old?.blob ?? null;
      const wanted = next?.blob ?? null;
      // No local observation means no new ancestry acknowledgement either.
      if (!this.full && !this.dirty.has(physical) && expected === wanted) continue;
      const actual = await this._observedHash(physical);
      if (actual === wanted) {
        if (this._bind(s, physical, next)) await this._checkpointProgress(s);
        continue;
      }
      if (actual !== expected) { deferred.add(physical); continue; }
      const deletionIds = old && physical === old.path && nextView.versions.get(old.path)?.size === 1
        ? nextView.versions.get(old.path).get(null) : null;
      const absent = !next && deletionIds ? { path: old.path, parents: deletionIds } : null;
      const known = next?.parents || nextView.tips.get(old?.path) || [];
      plans.push({ physical, next, expected, wanted, absent, known, size: 0 });
    }
    // HEADs transfer metadata only, in the same bounded pool. The remote passes
    // each preflight to the subsequent GET instead of issuing another HEAD.
    await parallel(plans.filter(row => row.next), async row => {
      this.local.checkActive?.();
      const size = this.remote.getBlobSize ? await this.remote.getBlobSize(row.wanted) : null;
      if (size !== null && (!Number.isSafeInteger(size) || size < 0 || size > MAX_BYTES)) throw new Error('Invalid remote blob size');
      row.size = size === null ? MAX_BYTES : size;
    }, this.concurrency);
    let downloadDone = 0;
    const downloadTotal = plans.filter(row => row.next).length;
    for (const batch of this._batches(plans)) {
      try {
        await parallel(batch, async row => {
          this.local.checkActive?.();
          row.data = row.next ? await this.remote.getBlob(row.wanted, row.size) : null;
          if (row.data !== null && row.data.byteLength > row.size) throw new Error('Downloaded content exceeds reserved size: ' + row.physical);
          if (await this._hash(row.data) !== row.wanted) throw new Error('Downloaded content checksum mismatch for ' + row.physical);
        }, this.concurrency);
        // All completed payloads stay charged to this batch until CAS and journal
        // acknowledgement finish. No next batch starts while these bytes are held.
        for (const row of batch) {
          const { physical, next, expected, wanted, absent, known, data } = row;
          this.local.checkActive?.();
          s.pending = { kind: 'apply', physical, next,
            ...(s.splitJournal && s.receiptSupported ? { absent, known } : {}) };
          await this._beginPending(s);
          const applied = await this.local.compareAndSet(physical, expected, data);
          if (applied) {
            this.observed.set(physical, wanted);
            this._bind(s, physical, next);
            if (absent) this._setAbsent(s, absent.path, absent.parents);
            await this._completeOperation(s, next, absent, known);
            if (next) {
              result.downloaded++;
              if (this.local.directorySnapshot) {
                let dir = parentDirectory(physical);
                if (!this.local.directorySnapshot.has(dir)) {
                  const chain = [];
                  while (dir && !this.local.directorySnapshot.has(dir)) { chain.push(dir); dir = parentDirectory(dir); }
                  for (let i = chain.length - 1; i >= 0; i--) {
                    const current = chain[i], parent = parentDirectory(current);
                    this.local.directorySnapshot.set(current, directoryRecord());
                    this.local.directorySnapshot.get(parent)?.folders.add(current);
                  }
                }
                this.local.directorySnapshot.get(parentDirectory(physical))?.files.add(physical);
              }
            } else {
              result.deleted++; s.appliedDeletions.add(physical);
              this.local.directorySnapshot?.get(parentDirectory(physical))?.files.delete(physical);
            }
          } else {
            this.observed.delete(physical);
            deferred.add(physical); // An editor change after the scan must survive.
          }
          await this._finishPending(s);
          await this._checkpointProgress(s);
          row.data = null;
          if (next) {
            downloadDone++;
            this.onProgress?.({ phase: 'download', done: downloadDone, total: downloadTotal });
          }
        }
      } finally {
        for (const row of batch) row.data = null;
      }
    }
    await this._save(s);
  }

  async _run(selected, options = {}) {
    try { return await this._runOnce(selected, options); }
    finally { this.remote.clearBlobPreflights?.(); }
  }

  async _pruneDirectories(s, view, deferred, result, callbacks = {}) {
    if (!this.local.pruneEmptyDirectories) return;
    const directories = new Set(), protectedDirectories = new Set(), appliedParents = new Set();
    const parents = (name, target) => {
      for (let slash = name.lastIndexOf('/'); slash > 0; slash = name.lastIndexOf('/', slash - 1)) {
        target.add(name.slice(0, slash));
      }
    };
    for (const name of s.appliedDeletions) parents(name, appliedParents);
    // Desktop only prunes files actually removed by this round's successful
    // apply CAS. Local edits, old tombstones and crash recovery are not origins.
    // Keep the legacy mobile adapter's opt-in/test behavior unchanged.
    if (this.local.syncAppliedDirectoryCleanup) {
      for (const dir of appliedParents) directories.add(dir);
    } else {
      for (const name of this.full ? s.absent.keys() : s.cleanupPaths) {
        const versions = view.versions.get(name);
        if (s.absent.has(name) && versions?.size === 1 && versions.has(null) && !deferred.has(name)) parents(name, directories);
      }
    }
    if (!directories.size) return;
    for (const names of [view.files.keys(), s.files.keys(), deferred, this.nextStaleCopies.keys()]) {
      for (const name of names) parents(name, protectedDirectories);
    }
    for (const dir of this.retainedDirectories()) {
      protectedDirectories.add(dir); parents(dir, protectedDirectories);
      for (const candidate of directories) if (candidate.startsWith(dir + '/')) protectedDirectories.add(candidate);
      for (const candidate of appliedParents) if (candidate.startsWith(dir + '/')) protectedDirectories.add(candidate);
    }
    for (const dir of protectedDirectories) { directories.delete(dir); appliedParents.delete(dir); }
    if (directories.size) result.cleanedDirectories = await this.local.pruneEmptyDirectories(directories);
    if (this.local.directoryCleanupBlocked && appliedParents.size &&
        typeof callbacks.autoTrashDirectory === 'function' && typeof this.local.inspectDirectories === 'function') {
      const eligibleFromRecords = records => {
        const eligible = new Map();
        if (!records) return eligible;
        const ordered = [...records.keys()].filter(Boolean).sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b));
        for (const dir of ordered) {
          const record = records.get(dir);
          if (!appliedParents.has(dir) || record.blocked || record.files.size > 0) continue;
          let count = 0, blocked = false;
          for (const child of record.folders) {
            const e = eligible.get(child);
            if (!e) { blocked = true; break; }
            count += e.totalCount;
          }
          if (!blocked) eligible.set(dir, { path: dir, totalCount: 1 + count });
        }
        return eligible;
      };
      const roots = [...appliedParents].filter(d => !appliedParents.has(parentDirectory(d))).sort();
      const topCandidates = [];
      for (const root of roots) {
        try {
          const records = await this.local.inspectDirectories(root);
          const eligible = eligibleFromRecords(records);
          for (const entry of eligible.values()) {
            if (!eligible.has(parentDirectory(entry.path))) topCandidates.push(entry);
          }
        } catch {}
      }
      topCandidates.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      const cleaned = new Set();
      for (const entry of topCandidates) {
        try {
          const ok = await callbacks.autoTrashDirectory(entry.path, async () => {
            const fresh = await this.local.inspectDirectories(entry.path);
            return eligibleFromRecords(fresh).has(entry.path) ? fresh : null;
          });
          if (ok === true) {
            result.cleanedDirectories += entry.totalCount;
            forgetDirectory(this.local.directorySnapshot, entry.path);
            for (const d of appliedParents) if (underDirectory(d, entry.path)) cleaned.add(d);
          }
        } catch {}
      }
      if ([...appliedParents].every(d => cleaned.has(d))) this.local.directoryCleanupBlocked = false;
    }
  }

  async _restoreStaged(s, tx) {
    const pending = s.pending, next = pending?.next;
    const base = s.files.get(tx.name);
    // Recreate only a downloaded payload authorized by the exact unfinished
    // apply journal, its old binding and checksum-validated remote revisions.
    if (pending?.kind !== 'apply' || pending.physical !== tx.name || !next ||
        next.blob !== tx.next || (base?.blob ?? null) !== tx.expected ||
        (base && base.path !== next.path) || s.completedOperations.has(pending.operationId) ||
        !Array.isArray(next.parents) || !next.parents.length || !next.parents.every(id => {
          const rev = s.revs.get(id);
          return rev && rev.path === next.path && rev.blob === tx.next;
        })) throw new Error('手机暂存记录与同步日志不一致；已停止自动恢复，请保留 local-state。');
    checkPhysical(tx.name); safePath(next.path);
    return this.remote.getBlob(tx.next);
  }

  async _runOnce(selected, options = {}) {
    // A failed sync may leave a journal. Never authorize directory cleanup using
    // an older successful round until a new successful round restores context.
    this.directoryContext = null;
    this.onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const result = counts();
    const started = Date.now();
    this.stats = result.stats;
    this.observed = new Map();
    this.full = selected !== undefined || options.full !== false || options.deep === true;
    this.allowFastRemote = options.allowFastRemote === true && selected === undefined && !options.decisions && options.deep !== true;
    this.dirty = new Set(options.dirty || []);
    this.keep = new Set(options.keep || []);
    this.nextStaleCopies = this.full ? new Map() : new Map(this.staleCopies);
    result.stats.full = Number(this.full);
    this.local.stats = this.state.stats = result.stats;
    if (this.remote.setStats) this.remote.setStats(result.stats);
    else {
      this.remote.stats = result.stats;
      if (this.remote.request) this.remote.request.stats = result.stats;
    }
    await this.local.beginRound?.({ deep: options.deep === true });
    this.onProgress?.({ phase: 'list' });
    let s;
    await this.local.recover?.(async tx => {
      // Ordinary local crash recovery still works offline. Only a genuinely
      // missing staged payload needs the remote history and a fresh blob GET.
      s ||= await this._open();
      return this._restoreStaged(s, tx);
    });
    s ||= await this._open();
    await this._recover(s, result);
    // Finish an old embedded intent through its original durable snapshot path
    // before subsequent operations start using the independent pending file.
    if (s.legacyPending) { s.legacyPending = false; s.splitJournal = true; }
    const before = s.revs.size === s.initialRevsCount ? s.initialSnapshot : snapshot(s.revs);
    if (selected !== undefined) {
      await this._resolve(s, selected, before, result);
    }
    if (options.decisions) await this._confirm(s, before, options.decisions, options.decisionCallbacks || {}, result);
    const deferred = new Set();
    const captureView = selected === undefined && !options.decisions ? before : snapshot(s.revs);
    const capturedRevisionCount = s.revs.size;
    await this._capture(s, captureView, result, deferred);
    const after = s.revs.size === capturedRevisionCount ? captureView : snapshot(s.revs);
    await this._apply(s, after, result, deferred);
    const reviewed = new Map();
    for (const [path, versions] of after.versions) {
      if (!deferred.has(path)) {
        if (versions.size === 1 && versions.has(null)) {
          // A later local recreation acknowledges only deletions already observed here.
          const ids = versions.get(null);
          if (!this.full && !this.dirty.has(path) && sameIds(s.absent.get(path) || [], ids)) continue;
          if (await this._observedHash(path) === null) this._setAbsent(s, path, ids);
        } else if (s.files.has(path)) {
          this._setAbsent(s, path, null);
        }
      }
      if (versions.size > 1) {
        result.conflictPaths.push(path);
        reviewed.set(path, after.tips.get(path));
      }
    }
    for (const physical of deferred) {
      const path = after.files.get(physical)?.path ?? s.files.get(physical)?.path ?? physical;
      reviewed.delete(path);
    }
    if (s.reviewed.size !== reviewed.size || [...reviewed].some(([path, ids]) => !sameIds(s.reviewed.get(path) || [], ids))) {
      s.reviewed = reviewed; s.changed = true;
    }
    result.conflictPaths.sort();
    result.conflicts = result.conflictPaths.length;
    result.deferredPaths = [...deferred].sort();
    result.deferred = result.deferredPaths.length;
    await this._save(s);
    await this.local.flush?.();
    await this.remote.flushRevisionCache?.();
    if (s.publishedRevisions.length) {
      await this.remote.publishFeed?.(s.publishedRevisions, s.publishedBlobSizes);
    }
    if (!result.stats.fastRemote) {
      await this.remote.maybePublishSnapshot?.([...s.revs.values()]);
    }
    await this.remote.flushAccelState?.();
    // File transactions, receipts and deletion baselines must be durable before
    // cosmetic directory cleanup. A failed cleanup is safe to retry in full.
    this.onProgress?.({ phase: 'cleanup' });
    await this._pruneDirectories(s, after, deferred, result, { autoTrashDirectory: options.autoTrashDirectory });
    result.directoryCleanupBlocked = !!this.local.directoryCleanupBlocked;
    for (const [path, entry] of this.nextStaleCopies) {
      const versions = after.versions.get(path);
      if (s.files.has(path) || versions?.size !== 1 || !versions.has(null)) this.nextStaleCopies.delete(path);
      else entry.tips = [...after.tips.get(path)];
    }
    this.staleCopies = this.nextStaleCopies;
    result.staleCopies = [...this.staleCopies.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      .map(entry => ({ path: entry.path, hash: entry.hash, tips: [...entry.tips] }));
    result.stalePaths = result.staleCopies.map(entry => entry.path);
    result.confirmations = this._confirmationGroups(s, after, result.staleCopies);
    this.directoryContext = { history: [...after.byPath.keys()],
      protectedPaths: [...after.files.keys(), ...s.files.keys(), ...deferred, ...this.staleCopies.keys(),
        ...(s.pending ? [s.pending.physical] : [])] };
    if (this.full || (s.appliedDeletions.size > 0 && this.local.directorySnapshot)) {
      this.emptyDirectories = this._residualDirectories(this.local.directorySnapshot);
    }
    result.emptyDirectories = this.emptyDirectories;
    result.stats.durationMs = Date.now() - started;
    this.onProgress = null;
    return result;
  }

  _residualDirectories(records) {
    if (!this.directoryContext) return [];
    return residualDirectories(records, { ...this.directoryContext, retained: this.retainedDirectories(),
      allowDSStore: this.local.syncAppliedDirectoryCleanup === true });
  }
}

module.exports = { SyncEngine };

},
"local":function(module,exports,require){
'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { directoryRecord, forgetDirectory } = require('./directories');
const { validateRevision } = require('./protocol');

const hash = (bytes, stats) => {
  if (stats) stats.hashBytes += typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.byteLength;
  return createHash('sha256').update(bytes).digest('hex');
};

function validateRelative(name) {
  if (typeof name !== 'string' || name.includes('\\') || /^[A-Za-z]:/.test(name) || /[\u0000-\u001f]/.test(name) ||
      name.split('/').some(p => !p || p.startsWith('.'))) {
    throw new Error('拒绝不安全的笔记路径');
  }
}

function safeDir(dir, create = false) {
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) throw new Error('路径不是普通文件夹：' + path.basename(dir));
}

function statMaybe(file) {
  try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atomicWrite(file, bytes) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, '.' + randomUUID() + '.tmp');
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, file); syncDir(dir); }
  finally { fs.rmSync(tmp, { force: true }); }
}

function readBytes(file, limit = Infinity) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('目标不是普通文件：' + path.basename(file));
    if (stat.size > limit) throw new Error((limit < 512 * 1024 * 1024 ? '文件大小在同步期间变化；请重试：' : '文件超过 512 MiB：') + path.basename(file));
    const data = fs.readFileSync(fd);
    if (data.byteLength > limit) throw new Error('文件大小在读取期间变化；请重试：' + path.basename(file));
    return data;
  } finally { fs.closeSync(fd); }
}


function receiptSequence(name) {
  const match = /^receipt-(\d{16})\.json$/.exec(name);
  if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) <= 0) throw new Error('完成日志文件名无效；已停止同步。');
  return Number(match[1]);
}
function checkReceiptWatermark(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('完成日志检查点水位无效；已停止同步。');
}

class DiskState {
  constructor(directory, url, user) {
    // Bind sync ancestry to both the collection and the account.
    const key = hash(JSON.stringify([new URL(url).href.replace(/\/+$/, ''), user]));
    this.key = key;
    this.file = path.join(directory, 'state-' + key + '.json');
    this.revisionCacheFile = path.join(directory, 'rev-cache-' + key + '.ndjson');
    this.accelStateFile = path.join(directory, 'accel-state-' + key + '.json');
    this.pendingFile = path.join(directory, 'pending-' + key + '.json');
    this.receiptDirectory = path.join(directory, 'completed-' + key);
    this.receiptSequence = undefined;
    this.receiptFloor = 0;
    this.staging = path.join(directory, 'outbox-' + key);
  }
  async load() {
    const data = readBytes(this.file);
    return data === null ? null : JSON.parse(data.toString('utf8'));
  }
  async save(value) { atomicWrite(this.file, JSON.stringify(value)); }
  async loadRevisionCache() {
    try {
      const data = readBytes(this.revisionCacheFile);
      if (data === null) return [];
      const rows = [];
      for (const line of data.toString('utf8').split('\n')) {
        if (!line) continue;
        try { rows.push(validateRevision(JSON.parse(line))); } catch {}
      }
      return rows;
    } catch { return []; }
  }
  async saveRevisionCache(revisions) {
    const content = revisions.map(rev => JSON.stringify(rev)).join('\n') + (revisions.length ? '\n' : '');
    atomicWrite(this.revisionCacheFile, content);
  }
  async loadAccelState() {
    try {
      const data = readBytes(this.accelStateFile);
      return data === null ? null : JSON.parse(data.toString('utf8'));
    } catch { return null; }
  }
  async saveAccelState(value) {
    atomicWrite(this.accelStateFile, JSON.stringify(value));
  }
  async loadPending() {
    const data = readBytes(this.pendingFile);
    if (data === null) return null;
    try {
      const row = JSON.parse(data.toString('utf8'));
      if (row.version !== 1 || typeof row.payload !== 'string' || hash(row.payload, this.stats) !== row.hash) throw new Error('checksum');
      const pending = JSON.parse(row.payload);
      if (!pending || typeof pending !== 'object' || Array.isArray(pending)) throw new Error('payload');
      return pending;
    } catch { throw new Error('同步待处理日志损坏；已停止同步。'); }
  }
  async savePending(value) {
    const previous = await this.loadPending();
    const payload = JSON.stringify(value);
    if (previous !== null) {
      if (JSON.stringify(previous) !== payload) throw new Error('仍有未完成的同步日志；请先恢复。');
      return;
    }
    atomicWrite(this.pendingFile, JSON.stringify({ version: 1, payload, hash: hash(payload, this.stats) }));
  }
  async clearPending() {
    fs.rmSync(this.pendingFile, { force: true });
    syncDir(path.dirname(this.pendingFile));
  }
  receiptFiles() {
    if (!statMaybe(this.receiptDirectory)) return [];
    safeDir(this.receiptDirectory);
    const files = [];
    for (const item of fs.readdirSync(this.receiptDirectory, { withFileTypes: true })) {
      if (item.name.startsWith('.')) continue; // Interrupted atomicWrite temporary files are not committed.
      if (!item.isFile()) throw new Error('完成日志不是普通文件；已停止同步。');
      files.push({ file: path.join(this.receiptDirectory, item.name), sequence: receiptSequence(item.name) });
    }
    return files.sort((a,b) => a.sequence - b.sequence);
  }
  async loadReceipts(afterSequence = 0) {
    checkReceiptWatermark(afterSequence);
    this.receiptFloor = Math.max(this.receiptFloor, afterSequence);
    this.receiptSequence = undefined;
    const files = this.receiptFiles(), entries = [];
    let expected = afterSequence + 1;
    for (const { file, sequence } of files) {
      if (sequence <= afterSequence) continue;
      if (sequence !== expected++) throw new Error('完成日志序号不连续；请保留现场。');
      try {
        const data = readBytes(file);
        if (data === null) throw new Error('missing');
        const row = JSON.parse(data.toString('utf8'));
        if (row.version !== 1 || row.sequence !== sequence || typeof row.payload !== 'string' ||
            hash(JSON.stringify([sequence, row.payload]), this.stats) !== row.hash) throw new Error('checksum');
        const entry = JSON.parse(row.payload);
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('payload');
        entries.push({ sequence, entry });
      } catch { throw new Error('同步完成日志损坏或校验失败；已停止同步。'); }
    }
    this.receiptSequence = Math.max(this.receiptFloor, files.at(-1)?.sequence || 0);
    return entries;
  }
  async saveReceipt(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('完成日志内容无效。');
    const directoryExisted = statMaybe(this.receiptDirectory) !== null;
    safeDir(this.receiptDirectory, true);
    if (!directoryExisted) syncDir(path.dirname(this.receiptDirectory));
    if (this.receiptSequence === undefined) await this.loadReceipts(this.receiptFloor);
    const sequence = this.receiptSequence + 1;
    checkReceiptWatermark(sequence);
    const payload = JSON.stringify(entry);
    const encoded = JSON.stringify({ version: 1, sequence, payload, hash: hash(JSON.stringify([sequence, payload]), this.stats) });
    const target = path.join(this.receiptDirectory, 'receipt-' + String(sequence).padStart(16, '0') + '.json');
    if (statMaybe(target)) throw new Error('完成日志序号已存在；请重新读取同步状态。');
    try { atomicWrite(target, encoded); this.receiptSequence = sequence; return sequence; }
    catch (error) { this.receiptSequence = undefined; throw error; }
  }
  async clearReceipts(throughSequence) {
    checkReceiptWatermark(throughSequence);
    this.receiptFloor = Math.max(this.receiptFloor, throughSequence);
    if (this.receiptSequence !== undefined) this.receiptSequence = Math.max(this.receiptSequence, throughSequence);
    const files = this.receiptFiles();
    for (const { file, sequence } of files) if (sequence <= throughSequence) fs.rmSync(file, { force: true });
    if (files.length) syncDir(this.receiptDirectory);
  }
  stagedPath(id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('无效的待上传内容编号');
    return path.join(this.staging, id);
  }
  async stageBlob(id, bytes) {
    safeDir(this.staging, true);
    if (hash(bytes, this.stats) !== id) throw new Error('待上传内容校验失败');
    atomicWrite(this.stagedPath(id), bytes);
  }
  async readStaged(id) {
    safeDir(this.staging);
    const bytes = readBytes(this.stagedPath(id));
    if (bytes === null || hash(bytes, this.stats) !== id) throw new Error('待上传内容缺失或损坏；已停止同步');
    return bytes;
  }
  async clearStaged(id) {
    safeDir(this.staging);
    fs.rmSync(this.stagedPath(id), { force: true });
  }
}

class DiskVault {
  constructor(root, configDir = '.obsidian', guard = () => true, options = {}) {
    this.root = fs.realpathSync(root);
    this.configDir = configDir;
    this.guard = guard;
    this.hashCache = new Map();
    this.tracksStats = true;
    this.syncAppliedDirectoryCleanup = true;
    this.transferBudget = 128 * 1024 * 1024;
    if (!configDir || /[\/\\]/.test(configDir) || configDir === '.' || configDir === '..') {
      throw new Error('不支持这个 Obsidian 配置目录');
    }
    let dir = this.root;
    if (options.privateDir !== undefined) {
      if (typeof options.privateDir !== 'string' || !path.isAbsolute(options.privateDir)) {
        throw new Error('私有目录必须是绝对路径');
      }
      dir = options.privateDir;
      safeDir(dir, true);
    } else {
      for (const part of [configDir, 'plugins', 'obsidian-webdav-versions', 'local-state']) {
        dir = path.join(dir, part);
        safeDir(dir, true);
      }
    }
    this.privateDir = dir;
    this.transaction = path.join(dir, 'file-transaction');
  }

  filePath(name, createParents = false) {
    validateRelative(name);
    const parts = name.split('/');
    if (parts[0].normalize('NFC').toLowerCase() === this.configDir.normalize('NFC').toLowerCase()) throw new Error('跳过 Obsidian 配置目录');
    const filename = parts.pop();
    let dir = this.root;
    for (const part of parts) {
      dir = path.join(dir, part);
      if (createParents || statMaybe(dir)) safeDir(dir, createParents);
    }
    const file = path.join(dir, filename);
    // A linked note (including a dangling link) is never a missing note.
    if (statMaybe(file)?.isSymbolicLink()) throw new Error('笔记路径是符号链接，已停止同步：' + name);
    return file;
  }

  async list() {
    this.recover();
    const files = [];
    const directories = new Map();
    const visit = async (base, prefix) => {
      const record = directoryRecord(); directories.set(prefix.slice(0, -1), record);
      for (const e of await fsp.readdir(base, { withFileTypes: true })) {
        const rel = prefix + e.name.normalize('NFC');
        if (e.isSymbolicLink() || (e.name.startsWith('.') && e.name !== '.DS_Store') || (!prefix && e.name.toLowerCase() === this.configDir.toLowerCase())) { record.blocked = true; continue; }
        if (e.name === '.DS_Store') { if (e.isFile()) record.files.add(rel); else record.blocked = true; continue; }
        if (e.isDirectory()) { record.folders.add(rel); await visit(this.filePath(rel), rel + '/'); }
        else if (e.isFile()) { record.files.add(rel); files.push(rel); }
        else throw new Error('笔记库包含特殊文件，请移出同步范围：' + rel);
      }
    };
    await visit(this.root, '');
    this.directorySnapshot = directories;
    return files;
  }

  async pruneEmptyDirectories(directories) {
    const ordered = [...new Set(directories)].sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b));
    for (const dir of ordered) this.filePath(dir);
    const blocked = new Set();
    let removed = 0;
    for (const dir of ordered) {
      if (blocked.has(dir)) continue;
      try {
        // No preliminary emptiness check: the kernel rejects any content,
        // including a file created immediately before this call.
        await fsp.rmdir(this.filePath(dir));
        forgetDirectory(this.directorySnapshot, dir);
        removed++;
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        // A failed child ends this ancestor chain, but not independent siblings.
        for (let slash = dir.lastIndexOf('/'); slash > 0; slash = dir.lastIndexOf('/', slash - 1)) blocked.add(dir.slice(0, slash));
      }
    }
    return removed;
  }

  validateDirectory(dir) { this.filePath(dir); }
  async inspectDirectories(dir) {
    this.validateDirectory(dir);
    const records = new Map();
    const visit = async name => {
      const file = this.filePath(name);
      if (!statMaybe(file)?.isDirectory()) return false;
      const record = directoryRecord(); records.set(name, record);
      for (const e of await fsp.readdir(file, { withFileTypes: true })) {
        const child = name + '/' + e.name.normalize('NFC');
        if (e.isSymbolicLink() || (e.name.startsWith('.') && e.name !== '.DS_Store')) record.blocked = true;
        else if (e.isDirectory() && e.name !== '.DS_Store') {
          record.folders.add(child); if (!await visit(child)) record.blocked = true;
        } else if (e.isFile()) record.files.add(child);
        else record.blocked = true;
      }
      return true;
    };
    try { return await visit(dir) ? records : null; }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error; }
  }

  readFile(file, limit) {
    const data = readBytes(file, limit);
    if (data !== null && this.stats && !file.startsWith(this.privateDir + path.sep)) this.stats.vaultReads++;
    return data;
  }
  hashOf(value) { return hash(value, this.stats); }
  async read(name, limit = 512 * 1024 * 1024) { return this.readFile(this.filePath(name), Math.min(512 * 1024 * 1024, limit)); }
  async size(name) {
    const stat = statMaybe(this.filePath(name));
    if (!stat) return null;
    if (!stat.isFile()) throw new Error('笔记不是普通文件：' + name);
    if (stat.size > 512 * 1024 * 1024) throw new Error('文件超过 512 MiB：' + name);
    return stat.size;
  }

  beginRound({ deep = false } = {}) { if (deep) this.hashCache.clear(); }

  async hash(name) {
    const file = this.filePath(name);
    const stamp = async () => {
      let stat;
      try { stat = await fsp.lstat(file, { bigint: true }); }
      catch (e) { if (e.code === 'ENOENT') return null; throw e; }
      if (!stat.isFile()) throw new Error('笔记不是普通文件：' + name);
      if (stat.size > 512n * 1024n * 1024n) throw new Error('文件超过 512 MiB：' + name);
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
    };
    const before = await stamp();
    if (before === null) { this.hashCache.delete(name); return null; }
    const cached = this.hashCache.get(name);
    if (cached?.stamp === before) return cached.hash;
    const hasher = createHash('sha256');
    const stream = fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
    if (this.stats) this.stats.vaultReads++;
    for await (const chunk of stream) {
      if (this.stats) this.stats.hashBytes += chunk.byteLength;
      hasher.update(chunk);
    }
    if (before !== await stamp()) throw new Error('笔记正在变动，将在下一轮重试：' + name);
    const value = hasher.digest('hex');
    this.hashCache.set(name, { stamp: before, hash: value });
    return value;
  }

  // An interrupted replacement leaves a journal and the original inode. Recovery never
  // overwrites a newly created destination; a raced version is kept for manual recovery.
  recover() {
    if (!statMaybe(this.transaction)) return;
    safeDir(this.transaction);
    const metadata = this.readFile(path.join(this.transaction, 'intent.json'));
    const old = path.join(this.transaction, 'previous');
    if (!metadata) {
      if (statMaybe(old)) throw new Error('本地恢复记录不完整：' + this.transaction);
      this.finishTransaction();
      return;
    }
    const tx = JSON.parse(metadata);
    const file = this.filePath(tx.name, true);
    const previous = this.readFile(old);
    if (previous !== null) {
      if (this.hashOf(previous) !== tx.expected) {
        if (!statMaybe(file)) fs.linkSync(old, file);
        else if (this.hashOf(this.readFile(file)) !== this.hashOf(previous)) throw new Error('检测到另一程序同时写入，原文保存在 ' + old);
      } else if (!statMaybe(file) && tx.next !== null) {
        const staged = path.join(this.transaction, 'next');
        if (this.hashOf(this.readFile(staged)) !== tx.next) throw new Error('本地暂存校验失败：' + staged);
        fs.linkSync(staged, file);
      }
    }
    syncDir(path.dirname(file));
    this.finishTransaction();
  }

  finishTransaction() {
    // Detach atomically, so a crash midway through cleanup cannot corrupt the journal.
    const garbage = this.transaction + '-done-' + randomUUID();
    fs.renameSync(this.transaction, garbage);
    syncDir(this.privateDir);
    fs.rmSync(garbage, { recursive: true });
  }

  async compareAndSet(name, expected, next) {
    this.recover();
    const file = this.filePath(name, next !== null);
    const before = this.readFile(file, 512 * 1024 * 1024);
    if ((before === null ? null : this.hashOf(before)) !== expected || !this.guard(name, before)) return false;
    if ((next === null && before === null) || (next !== null && before !== null && next.equals(before))) return true;
    fs.mkdirSync(this.transaction, { mode: 0o700 });
    const old = path.join(this.transaction, 'previous');
    const staged = path.join(this.transaction, 'next');
    try {
      if (next !== null) atomicWrite(staged, next);
      atomicWrite(path.join(this.transaction, 'intent.json'), JSON.stringify({ name, expected, next: next === null ? null : this.hashOf(next) }));
      syncDir(this.privateDir);
      if (before !== null) {
        try { fs.renameSync(file, old); }
        catch (err) { if (err.code === 'ENOENT') { this.finishTransaction(); return false; } throw err; }
        if (this.hashOf(this.readFile(old)) !== expected) { this.recover(); return false; }
      }
      if (next !== null) {
        try { fs.linkSync(staged, file); }
        catch (err) {
          if (err.code !== 'EEXIST') throw err;
          this.recover();
          return false;
        }
      }
      syncDir(path.dirname(file));
      this.finishTransaction();
      return true;
    } catch (err) {
      // Leave the intent and bytes in place for the next scan.
      throw err;
    }
  }
}

module.exports = { DiskState, DiskVault };

},
"migration":function(module,exports,require){
'use strict';
const { DavRemote, checkedRevision } = require('./dav');
const { bytes, digest, randomUUID } = require('./bytes');
const { project } = require('./protocol');
const { ShardedStore, FORMAT_TEXT, MARKER, HASH_NAME, REV_LIMIT, parallel, validFormat, mkdir } = require('./sharded');
const BLOB_LIMIT = 512 * 1024 * 1024;
const PROGRESS_TEXT = JSON.stringify({version:2,state:'migration',layout:'sha256-prefix-1'});

async function putMarker(remote,url,content) {
  await remote.immutable(url,bytes(content),'application/json',REV_LIMIT,data=>{
    if(digest(data)!==digest(content)) throw new Error('迁移标记与预期不符。');
  });
}
function verifyObject(name,data) {
  const match=HASH_NAME.exec(name);
  if(!match) throw new Error('无效的同步对象名称。');
  if(match[2]==='json') return checkedRevision(data,match[1]);
  if(digest(data)!==match[1]) throw new Error('迁移对象的内容校验失败；对象仍保留在远端。');
  return null;
}
async function move(remote,source,destination) {
  if(source.origin!==remote.base.origin || destination.origin!==remote.base.origin) throw new Error('拒绝跨站迁移。');
  const result=await remote.call('MOVE',source,{Destination:destination.href,Overwrite:'F'},undefined,REV_LIMIT);
  if(![201,204].includes(result.status)) throw new Error('远端移动未确认：HTTP '+result.status+'；保留迁移记录后重试。');
}

// Explicit maintenance operation. Call only after all clients have paused sync.
// No DELETE is issued: each original object is moved intact; duplicate copies
// are archived. Record identities, parent links, payload bytes and local state stay unchanged.
async function migrateStorage(options,{knownIds=[],saveRevision,checkpoint=async()=>{},progress=()=>{}}={}) {
  if(typeof saveRevision!=='function') throw new Error('必须先准备版本记录的本地备份回调。');
  const legacy=new DavRemote(options), target=new ShardedStore(options,legacy);
  await legacy.probe();
  if(await legacy.propfind(legacy.folder,0,true)===null) throw new Error('旧版本目录不存在，不能推测迁移来源。');
  const existing=await legacy.read(new URL('format.json',target.folder),REV_LIMIT,true);
  if(existing!==null) {
    if(!validFormat(existing)) throw new Error('远端已有不支持的格式。');
    const rows=await target.listRevisions();
    return {alreadyComplete:true,revisions:rows.length,moved:0};
  }
  if(await legacy.read(new URL('rollback.json',target.folder),REV_LIMIT,true)!==null) throw new Error('远端回退未完成。');
  await mkdir(legacy,target.folder);
  await putMarker(legacy,new URL('migration.json',target.folder),PROGRESS_TEXT);
  await putMarker(legacy,new URL(MARKER,legacy.folder),PROGRESS_TEXT);
  let moved=0,duplicates=0,passes=0;
  const verified=new Set();
  const created=new Map();
  const ensureBucket=bucket=>{
    if(!created.has(bucket)) created.set(bucket,mkdir(legacy,new URL(bucket+'/',target.folder)));
    return created.get(bucket);
  };
  const duplicateFolder=new URL('obsidian-webdav-versions-v1-duplicates/',legacy.base);
  for (;;) {
    if(++passes>10000) throw new Error('旧客户端持续写入，迁移已暂停。');
    const listing=await legacy.propfind(legacy.folder,1);
    const names=[];
    for(const [name,dir] of listing) {
      if(name===MARKER&&!dir) continue;
      if(dir||!HASH_NAME.test(name)) throw new Error('旧目录有未知条目；未移动该条目。');
      names.push(name);
    }
    if(!names.length) break;
    // Drain a bounded batch. The next listing exposes entries hidden behind the cap.
    await parallel(names.slice(0,256),async name=>{
      const match=HASH_NAME.exec(name),limit=match[2]==='json'?REV_LIMIT:BLOB_LIMIT;
      const source=new URL(name,legacy.folder), destination=target.objectURL(match[1],'.'+match[2]);
      await ensureBucket(match[1][0]);
      if(match[2]==='json') {
        const data=await legacy.read(source,limit);verifyObject(name,data);await saveRevision(name,data);
      }
      const prior=await legacy.read(destination,limit,true);
      if(prior!==null) {
        verifyObject(name,prior);
        // Preserve a duplicate left by an old in-flight writer, without deleting it.
        const original=await legacy.read(source,limit);verifyObject(name,original);
        if(digest(original)!==digest(prior)) throw new Error('同名迁移对象存在内容差异。');
        await mkdir(legacy,duplicateFolder);
        const archivedName=randomUUID()+'-'+name;
        await move(legacy,source,new URL(archivedName,duplicateFolder));
        const archived=await legacy.read(new URL(archivedName,duplicateFolder),limit);
        if(digest(archived)!==digest(original)) throw new Error('重复对象归档校验失败。');
        duplicates++;
        await checkpoint({name,archive:archivedName,verified:true});
      } else {
        await move(legacy,source,destination);
        verifyObject(name,await legacy.read(destination,limit));
        await checkpoint({name,verified:true});
      }
      verified.add(name);moved++;progress({phase:'moving',moved,duplicates,passes});
    },2);
  }
  const objects=await target.inventory();
  // After an interrupted MOVE the source may already be absent. Reverify every
  // destination not verified in this process before declaring migration complete.
  await parallel([...objects.keys()].filter(n=>n.endsWith('.blob')&&!verified.has(n)),async name=>{
    verifyObject(name,await legacy.read(objects.get(name),BLOB_LIMIT));
  },2);
  const rows=[];
  await parallel([...objects.keys()].filter(n=>n.endsWith('.json')),async name=>{
    const data=await legacy.read(objects.get(name),REV_LIMIT);
    rows.push(verifyObject(name,data));await saveRevision(name,data);
  });
  const ids=new Set(rows.map(r=>r.id));
  if(knownIds.some(id=>!ids.has(id))) throw new Error('迁移后仍缺少本机已确认的版本；未发布新格式。');
  project(rows); // Parent closure, path collisions and revision hashes must all hold.
  for(const row of rows) if(row.blob!==null&&!objects.has(row.blob+'.blob')) throw new Error('迁移后附件不完整；未发布新格式。');
  const finalLegacy=await legacy.propfind(legacy.folder,1);
  if([...finalLegacy.keys()].some(name=>name!==MARKER)) throw new Error('旧客户端仍在写入；请暂停后重试迁移。');
  await putMarker(legacy,new URL('format.json',target.folder),FORMAT_TEXT);
  const result={version:2,moved,duplicates,revisions:rows.length,objects:objects.size,passes};
  await checkpoint({complete:true,...result});progress({phase:'complete',...result});
  return result;
}

async function rollbackStorage(options,{checkpoint=async()=>{},progress=()=>{}}={}) {
  const legacy=new DavRemote(options), target=new ShardedStore(options,legacy);
  if(await legacy.propfind(target.folder,0,true)===null) return {alreadyRolledBack:true};
  await mkdir(legacy,legacy.folder);
  await putMarker(legacy,new URL('rollback.json',target.folder),JSON.stringify({version:2,state:'rollback'}));
  const objects=await target.inventory();let moved=0;
  const archive=new URL('obsidian-webdav-layout-backup-'+randomUUID()+'/',legacy.base);
  // All objects are enumerated from small buckets; the flat destination may be capped.
  await parallel([...objects],async([name,source])=>{
    const limit=name.endsWith('.json')?REV_LIMIT:BLOB_LIMIT;
    const data=await legacy.read(source,limit);verifyObject(name,data);
    const destination=new URL(name,legacy.folder);
    const existing=await legacy.read(destination,limit,true);
    if(existing!==null) {
      if(digest(existing)!==digest(data)) throw new Error('旧路径已有不同内容，回退已暂停。');
      // Keep the duplicate in the layout archive when that directory is moved below.
    } else {
      await move(legacy,source,destination);
      if(digest(await legacy.read(destination,limit))!==digest(data)) throw new Error('回退对象校验失败。');
    }
    moved++;await checkpoint({name,restored:true});progress({phase:'rollback',moved});
  },2);
  // Archive metadata and empty directories, never recursively delete remote data.
  await move(legacy,target.folder,archive);
  if(await legacy.read(new URL(MARKER,legacy.folder),REV_LIMIT,true)!==null) {
    await move(legacy,new URL(MARKER,legacy.folder),new URL('v1-marker.json',archive));
  }
  return {restored:moved,archivedLayout:true};
}

module.exports={migrateStorage,rollbackStorage,verifyObject};

},
"mobile":function(module,exports,require){
'use strict';
const { directoryRecord } = require('./directories');
const { bytes, text, arrayBuffer, digest, sha256, randomUUID } = require('./bytes');
const { validateRevision } = require('./protocol');
const { parallel } = require('./sharded');

// Native requestUrl buffers responses; keep mobile files below a conservative cap.
const MOBILE_LIMIT = 128 * 1024 * 1024;
const DOWNLOAD_CHUNK = 4 * 1024 * 1024;
const MOBILE_TIMEOUT_MS = 30_000;
const MOBILE_BLOB_TIMEOUT_MS = 120_000;
const mobileError = code => Object.assign(new Error(code), { code });

const timerSet = typeof setTimeout === 'function' ? (fn, ms) => setTimeout(fn, ms)
  : typeof window !== 'undefined' && typeof window?.setTimeout === 'function' ? (fn, ms) => window.setTimeout(fn, ms)
  : null;
const timerClear = typeof clearTimeout === 'function' ? id => clearTimeout(id)
  : typeof window !== 'undefined' && typeof window?.clearTimeout === 'function' ? id => window.clearTimeout(id)
  : () => {};

function mobileRequest(requestUrl, active = () => true, { timeoutMs = MOBILE_TIMEOUT_MS, blobTimeoutMs = MOBILE_BLOB_TIMEOUT_MS } = {}) {
  const send = (args, timeout = timeoutMs) => {
    if (request.stats) request.stats.httpRequests++;
    const pending = Promise.resolve().then(() => requestUrl(args));
    if (!timerSet || !Number.isFinite(timeout) || timeout <= 0) return pending;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = timerSet(() => {
        if (settled) return;
        settled = true;
        reject(mobileError('MOBILE_TIMEOUT'));
      }, timeout);
      pending.then(
        res => {
          if (settled) return;
          settled = true;
          timerClear(timer);
          resolve(res);
        },
        err => {
          if (settled) return;
          settled = true;
          timerClear(timer);
          reject(err);
        }
      );
    });
  };
  const request = async ({ url, method, headers, body, limit, preflight }) => {
    if (!active()) throw mobileError('MOBILE_PAUSED');
    const nativeHeaders = { ...headers };
    delete nativeHeaders['Content-Length']; delete nativeHeaders['Accept-Encoding'];
    let expectedLength = null;
    const isBlobTransfer = (method === 'GET' || method === 'PUT') && url.pathname.endsWith('.blob');
    // requestUrl has no streaming reader. Check size before allocating a blob.
    if (method === 'GET' && url.pathname.endsWith('.blob')) {
      const head = preflight?.url === url.href ? preflight : await send({ url: url.href, method: 'HEAD', headers: nativeHeaders, throw: false }, timeoutMs);
      const h = Object.fromEntries(Object.entries(head.headers || {}).map(([k,v]) => [k.toLowerCase(),v]));
      if (head.status !== 404) {
        if (head.status !== 200 || !/^\d+$/.test(h['content-length'] || '')) throw mobileError('MOBILE_HEAD_REQUIRED');
        if (Number(h['content-length']) > Math.min(limit, MOBILE_LIMIT)) throw mobileError('MOBILE_TOO_LARGE');
        const size = Number(h['content-length']);
        expectedLength = size;
        if (size > DOWNLOAD_CHUNK) {
          const assembled = new Uint8Array(size);
          for (let start = 0; start < size; start += DOWNLOAD_CHUNK) {
            if (!active()) throw mobileError('MOBILE_PAUSED');
            const end = Math.min(start + DOWNLOAD_CHUNK, size) - 1;
            const part = await send({ url: url.href, method: 'GET',
              headers: { ...nativeHeaders, Range: `bytes=${start}-${end}` }, throw: false }, blobTimeoutMs);
            if (!active()) throw mobileError('MOBILE_PAUSED');
            const ph = Object.fromEntries(Object.entries(part.headers || {}).map(([k,v]) => [k.toLowerCase(),v]));
            if (!(part.arrayBuffer instanceof ArrayBuffer)) throw mobileError('MOBILE_RANGE_INVALID');
            // Some DAV servers ignore Range. Accept one complete, bounded body.
            if (start === 0 && part.status === 200 && part.arrayBuffer.byteLength === size) {
              return { status: 200, headers: ph, body: bytes(part.arrayBuffer) };
            }
            if (part.status !== 206 || ph['content-range'] !== `bytes ${start}-${end}/${size}` || part.arrayBuffer.byteLength !== end-start+1) {
              throw mobileError('MOBILE_RANGE_INVALID');
            }
            assembled.set(bytes(part.arrayBuffer), start);
          }
          return { status: 200, headers: h, body: assembled };
        }
      }
      if (!active()) throw mobileError('MOBILE_PAUSED');
    }
    const response = await send({ url: url.href, method, headers: nativeHeaders,
      ...(body === undefined ? {} : { body: arrayBuffer(body) }), throw: false }, isBlobTransfer ? blobTimeoutMs : timeoutMs);
    if (!(response.arrayBuffer instanceof ArrayBuffer)) throw mobileError('MOBILE_TOO_LARGE');
    if (response.status === 200 && expectedLength !== null && response.arrayBuffer.byteLength !== expectedLength) throw mobileError('MOBILE_RANGE_INVALID');
    if (response.arrayBuffer.byteLength > Math.min(limit, MOBILE_LIMIT)) throw mobileError('MOBILE_TOO_LARGE');
    return { status: response.status, body: bytes(response.arrayBuffer),
      headers: Object.fromEntries(Object.entries(response.headers || {}).map(([k,v]) => [k.toLowerCase(),v])) };
  };
  request.tracksStats = true;
  request.requiresBlobHead = true;
  request.blobLimit = MOBILE_LIMIT;
  return request;
}

class AdapterIO {
  constructor(adapter) { this.adapter = adapter; this.confirmedDirectories = new Set(); }
  async hashOf(value) {
    if (value === null) return null;
    if (this.stats) this.stats.hashBytes += bytes(value).length;
    return sha256(value);
  }
  async mkdir(dir) {
    let prefix = '';
    for (const part of dir.split('/')) {
      prefix = prefix ? prefix + '/' + part : part;
      if (this.confirmedDirectories.has(prefix)) continue;
      const stat = await this.adapter.stat(prefix);
      if (!stat) await this.adapter.mkdir(prefix);
      else if (stat.type !== 'folder') throw new Error('同步工作目录被文件占用：' + prefix);
      this.confirmedDirectories.add(prefix);
    }
  }
  async read(path, limit = MOBILE_LIMIT, knownStat) {
    const stat = knownStat === undefined ? await this.adapter.stat(path) : knownStat;
    if (!stat) return null;
    if (stat.type !== 'file') throw new Error('文件路径被目录占用：' + path);
    if (stat.size > limit) throw new Error((limit < MOBILE_LIMIT ? '文件大小在同步期间变化；请重试：' : '手机单个文件上限为 128 MiB：') + path);
    const value = bytes(await this.adapter.readBinary(path));
    if (this.stats && this.privateDir && !path.startsWith(this.privateDir + '/')) this.stats.vaultReads++;
    if (value.length > limit) throw new Error((limit < MOBILE_LIMIT ? '文件大小在同步期间变化；请重试：' : '手机单个文件上限为 128 MiB：') + path);
    return value;
  }
  // The destination must be absent. Adapter.copy is documented to fail on existing files.
  async copyAbsent(from, to) {
    if (await this.adapter.exists(to)) return false;
    try { await this.adapter.copy(from, to); return true; }
    catch (err) { if (await this.adapter.exists(to)) return false; throw err; }
  }
  async writeFresh(path, value, knownHash = null) {
    const b = bytes(value);
    if (await this.adapter.exists(path)) throw new Error('暂存路径已经存在。');
    await this.adapter.writeBinary(path, arrayBuffer(b));
    const expected = knownHash || await this.hashOf(b);
    if (await this.hashOf(await AdapterIO.prototype.read.call(this, path)) !== expected) throw new Error('本地暂存写入校验失败。');
  }
}


function receiptSequence(name) {
  const match = /^receipt-(\d{16})\.json$/.exec(name);
  if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) <= 0) throw new Error('完成日志文件名无效；已停止同步。');
  return Number(match[1]);
}
function checkReceiptWatermark(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('完成日志检查点水位无效；已停止同步。');
}

// Two alternating, checksummed snapshots: a killed write cannot destroy the last
// complete snapshot. Mobile state is intentionally independent from desktop state.
class MobileState extends AdapterIO {
  constructor(adapter, directory, url, user) {
    super(adapter);
    this.directory = directory + '/mobile-state-' + digest(JSON.stringify([new URL(url).href.replace(/\/+$/, ''), user]));
    this.pendingFile = this.directory + '/pending.json';
    this.revisionCacheFile = this.directory + '/rev-cache.ndjson';
    this.accelStateFile = this.directory + '/accel-state.json';
    this.latest = undefined;
    this.cachedSlots = new Map();
    this.receiptSequence = undefined;
    this.receiptFloor = 0;
  }
  async snapshots() {
    const valid = []; let present = 0;
    for (const slot of [0,1]) {
      const file = this.directory + '/state-' + slot + '.json';
      const st = await this.adapter.stat(file);
      if (!st) { this.cachedSlots.delete(slot); continue; }
      present++;
      const cached = this.cachedSlots.get(slot);
      if (cached && Number.isFinite(st.mtime) && st.mtime === cached.mtime && st.size === cached.size && Date.now() - st.mtime >= 2000) {
        valid.push(cached.entry);
        continue;
      }
      const b = await super.read(file, MOBILE_LIMIT, st);
      if (b === null) { this.cachedSlots.delete(slot); continue; }
      try {
        const row = JSON.parse(text(b));
        if (Number.isSafeInteger(row.sequence) && row.sequence > 0 && typeof row.payload === 'string' && await this.hashOf(row.payload) === row.hash) {
          const entry = { ...row, slot, state: JSON.parse(row.payload) };
          if (Number.isFinite(st.mtime)) this.cachedSlots.set(slot, { mtime: st.mtime, size: st.size, entry });
          valid.push(entry);
        }
      } catch { /* Validation below stops on corruption of a committed slot. */ }
    }
    if (valid.length !== present) throw new Error('手机同步状态损坏；保留现场并停止同步。');
    return valid.sort((a,b) => b.sequence - a.sequence);
  }
  async load() {
    const latest = (await this.snapshots())[0];
    this.latest = latest ? { slot: latest.slot, sequence: latest.sequence } : null;
    return latest ? structuredClone(latest.state) : null;
  }
  async save(value) {
    await this.mkdir(this.directory);
    if (this.latest === undefined) await this.load();
    const latest = this.latest;
    const slot = latest ? 1 - latest.slot : 0;
    const sequence = (latest?.sequence || 0) + 1;
    const payload = JSON.stringify(value);
    const payloadHash = await this.hashOf(payload);
    const encoded = JSON.stringify({ sequence, payload, hash: payloadHash });
    const target = this.directory + '/state-' + slot + '.json';
    const tmp = this.directory + '/writing-' + randomUUID();
    try {
      await this.writeFresh(tmp, encoded);
      if (await this.adapter.exists(target)) await this.adapter.remove(target);
      await this.adapter.rename(tmp, target);
      this.latest = { slot, sequence };
      const st = await this.adapter.stat(target);
      if (st && Number.isFinite(st.mtime)) {
        this.cachedSlots.set(slot, { mtime: st.mtime, size: st.size, entry: { sequence, payload, hash: payloadHash, slot, state: structuredClone(value) } });
      } else this.cachedSlots.delete(slot);
    } catch (err) {
      // A failed rename may have completed before its response was lost.
      this.latest = undefined;
      this.cachedSlots.clear();
      throw err;
    }
  }
  async loadRevisionCache() {
    try {
      const data = await this.read(this.revisionCacheFile);
      if (data === null) return [];
      const rows = [];
      for (const line of text(data).split('\n')) {
        if (!line) continue;
        try { rows.push(validateRevision(JSON.parse(line))); } catch {}
      }
      return rows;
    } catch { return []; }
  }
  async saveRevisionCache(revisions) {
    await this.mkdir(this.directory);
    const payload = revisions.map(rev => JSON.stringify(rev)).join('\n') + (revisions.length ? '\n' : '');
    const tmp = this.directory + '/rev-cache-writing-' + randomUUID();
    await this.adapter.writeBinary(tmp, arrayBuffer(payload));
    if (await this.adapter.exists(this.revisionCacheFile)) await this.adapter.remove(this.revisionCacheFile);
    await this.adapter.rename(tmp, this.revisionCacheFile);
  }
  async loadAccelState() {
    try {
      const data = await this.read(this.accelStateFile);
      return data === null ? null : JSON.parse(text(data));
    } catch { return null; }
  }
  async saveAccelState(value) {
    await this.mkdir(this.directory);
    const tmp = this.directory + '/accel-state-writing-' + randomUUID();
    await this.adapter.writeBinary(tmp, arrayBuffer(JSON.stringify(value)));
    if (await this.adapter.exists(this.accelStateFile)) await this.adapter.remove(this.accelStateFile);
    await this.adapter.rename(tmp, this.accelStateFile);
  }
  async loadPending() {
    const data = await this.read(this.pendingFile);
    if (data === null) return null;
    try {
      const row = JSON.parse(text(data));
      if (row.version !== 1 || typeof row.payload !== 'string' || await this.hashOf(row.payload) !== row.hash) throw new Error('checksum');
      const pending = JSON.parse(row.payload);
      if (!pending || typeof pending !== 'object' || Array.isArray(pending)) throw new Error('payload');
      return pending;
    } catch { throw new Error('手机同步待处理日志损坏；已停止同步。'); }
  }
  async savePending(value) {
    await this.mkdir(this.directory);
    const previous = await this.loadPending();
    const payload = JSON.stringify(value);
    if (previous !== null) {
      if (JSON.stringify(previous) !== payload) throw new Error('仍有未完成的同步日志；请先恢复。');
      return;
    }
    const encoded = JSON.stringify({ version: 1, payload, hash: await this.hashOf(payload) });
    const tmp = this.directory + '/pending-writing-' + randomUUID();
    await this.writeFresh(tmp, encoded);
    await this.adapter.rename(tmp, this.pendingFile);
  }
  async clearPending() {
    if (await this.adapter.exists(this.pendingFile)) await this.adapter.remove(this.pendingFile);
  }
  async receiptFiles() {
    const stat = await this.adapter.stat(this.directory);
    if (!stat) return [];
    if (stat.type !== 'folder') throw new Error('同步工作目录被文件占用：' + this.directory);
    const listing = await this.adapter.list(this.directory), files = [];
    for (const file of [...listing.files, ...listing.folders]) {
      if (!file.startsWith(this.directory + '/') || file.slice(this.directory.length + 1).includes('/')) throw new Error('完成日志目录清单无效。');
      const name = file.slice(this.directory.length + 1);
      if (!name.startsWith('receipt-') || name.startsWith('receipt-writing-')) continue;
      if (listing.folders.includes(file)) throw new Error('完成日志被目录占用。');
      files.push({ file, sequence: receiptSequence(name) });
    }
    return files.sort((a,b) => a.sequence - b.sequence);
  }
  async loadReceipts(afterSequence = 0) {
    checkReceiptWatermark(afterSequence);
    this.receiptFloor = Math.max(this.receiptFloor, afterSequence);
    this.receiptSequence = undefined;
    const files = await this.receiptFiles(), entries = [];
    let expected = afterSequence + 1;
    for (const { file, sequence } of files) {
      if (sequence <= afterSequence) continue; // Durable checkpoint supersedes any leftover cleanup bytes.
      if (sequence !== expected++) throw new Error('完成日志序号不连续；请保留现场。');
      try {
        const data = await this.read(file);
        if (data === null) throw new Error('missing');
        const row = JSON.parse(text(data));
        if (row.version !== 1 || row.sequence !== sequence || typeof row.payload !== 'string' ||
            await this.hashOf(JSON.stringify([sequence, row.payload])) !== row.hash) throw new Error('checksum');
        const entry = JSON.parse(row.payload);
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('payload');
        entries.push({ sequence, entry });
      } catch { throw new Error('同步完成日志损坏或校验失败；已停止同步。'); }
    }
    this.receiptSequence = Math.max(this.receiptFloor, files.at(-1)?.sequence || 0);
    return entries;
  }
  async saveReceipt(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('完成日志内容无效。');
    await this.mkdir(this.directory);
    if (this.receiptSequence === undefined) await this.loadReceipts(this.receiptFloor);
    const sequence = this.receiptSequence + 1;
    checkReceiptWatermark(sequence);
    const payload = JSON.stringify(entry);
    const encoded = JSON.stringify({ version: 1, sequence, payload, hash: await this.hashOf(JSON.stringify([sequence, payload])) });
    const target = this.directory + '/receipt-' + String(sequence).padStart(16, '0') + '.json';
    const tmp = this.directory + '/receipt-writing-' + randomUUID();
    try {
      await this.writeFresh(tmp, encoded);
      await this.adapter.rename(tmp, target);
      this.receiptSequence = sequence;
      return sequence;
    } catch (error) { this.receiptSequence = undefined; throw error; }
  }
  async clearReceipts(throughSequence) {
    checkReceiptWatermark(throughSequence);
    this.receiptFloor = Math.max(this.receiptFloor, throughSequence);
    if (this.receiptSequence !== undefined) this.receiptSequence = Math.max(this.receiptSequence, throughSequence);
    for (const { file, sequence } of await this.receiptFiles()) {
      if (sequence <= throughSequence) await this.adapter.remove(file);
    }
  }
  blobPath(id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('无效的待上传内容编号。');
    return this.directory + '/outbox-' + id;
  }
  async stageBlob(id, value) {
    if (await this.hashOf(value) !== id) throw new Error('待上传内容校验失败。');
    await this.mkdir(this.directory);
    const target = this.blobPath(id);
    const present = await this.read(target);
    if (present !== null) {
      if (await this.hashOf(present) !== id) throw new Error('待上传内容损坏；保留现场。');
      return;
    }
    const tmp = this.directory + '/writing-' + randomUUID();
    await this.writeFresh(tmp, value);
    await this.adapter.rename(tmp, target);
  }
  async readStaged(id) {
    const value = await this.read(this.blobPath(id));
    if (value === null || await this.hashOf(value) !== id) throw new Error('待上传内容缺失或损坏；已停止同步。');
    return value;
  }
  async clearStaged(id) { const p = this.blobPath(id); if (await this.adapter.exists(p)) await this.adapter.remove(p); }
}

class MobileVault extends AdapterIO {
  constructor(adapter, configDir = '.obsidian', guard = () => true, active = () => true) {
    super(adapter);
    if (!configDir || /[\/\\]/.test(configDir) || configDir === '.' || configDir === '..') throw new Error('不支持这个 Obsidian 配置目录。');
    this.tracksStats = true;
    this.transferBudget = 32 * 1024 * 1024;
    this.configDir = configDir; this.guard = guard; this.active = active;
    this.privateDir = configDir + '/plugins/obsidian-webdav-versions/local-state';
    this.transaction = this.privateDir + '/mobile-transaction';
    this.cacheFile = this.privateDir + '/mobile-hash-cache.json';
    this.hashCache = new Map();
    this.statHints = new Map();
    this.readStamps = new Map();
    this.cacheWarm = new Set();
    this.cacheLoaded = false;
    this.cacheDirty = false;
    this.deep = false;
    this.directoryCleanupBlocked = false;
  }
  path(name) {
    if (typeof name !== 'string' || !name || /[\\\x00-\x1f]/.test(name) || /^[A-Za-z]:/.test(name) ||
        name.split('/').some(p => !p || p.startsWith('.')) || name.split('/')[0].toLowerCase() === this.configDir.toLowerCase()) {
      throw new Error('拒绝不安全的笔记路径。');
    }
    return name;
  }
  checkActive() { if (!this.active()) throw new Error('同步已暂停；请返回 Obsidian 前台。'); }
  async read(name, limit = MOBILE_LIMIT) {
    this.checkActive();
    const safe = this.path(name);
    const stat = await this.adapter.stat(safe);
    const value = await super.read(safe, Math.min(MOBILE_LIMIT, limit), stat);
    this.readStamps.set(safe, stat && value ? { mtime: stat.mtime, size: stat.size, length: value.length } : null);
    return value;
  }
  async size(name) {
    this.checkActive(); this.path(name);
    const stat = this.statHints.has(name) ? this.statHints.get(name) : await this.adapter.stat(name);
    if (!stat) return null;
    if (stat.type !== 'file') throw new Error('文件路径被目录占用：' + name);
    if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error('本地文件大小无效：' + name);
    if (stat.size > MOBILE_LIMIT) throw new Error('手机单个文件上限为 128 MiB：' + name);
    return stat.size;
  }
  beginRound({ deep = false } = {}) {
    this.statHints.clear();
    this.readStamps.clear();
    this.deep = deep;
    this.directoryCleanupBlocked = false;
  }
  async loadCache() {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    try {
      const data = await super.read(this.cacheFile);
      if (data === null) return;
      const row = JSON.parse(text(data));
      if (row.version !== 1 || !Array.isArray(row.entries)) throw new Error('Invalid hash cache');
      const entries = new Map();
      for (const [name, value] of row.entries) {
        this.path(name);
        if (!value || !Number.isFinite(value.mtime) || !Number.isSafeInteger(value.size) || value.size < 0 ||
            !/^[a-f0-9]{64}$/.test(value.hash)) throw new Error('Invalid hash cache entry');
        entries.set(name, { mtime: value.mtime, size: value.size, hash: value.hash });
      }
      this.hashCache = entries;
    } catch { this.hashCache.clear(); } // A cache is a hint; missing/corrupt hints must never stop sync.
  }
  invalidate(name) {
    if (this.hashCache.delete(name)) this.cacheDirty = true;
    this.statHints.delete(name);
    this.cacheWarm.add(name);
  }
  async recordHash(name, hash, size) {
    this.path(name); await this.loadCache();
    this.cacheWarm.delete(name);
    const before = this.readStamps.get(name);
    this.readStamps.delete(name);
    const after = await this.adapter.stat(name);
    if (before && after && after.type === 'file' && Number.isFinite(before.mtime) &&
        after.mtime === before.mtime && after.size === before.size && before.size === size && before.length === size) {
      const cached = this.hashCache.get(name);
      if (!cached || cached.mtime !== after.mtime || cached.size !== after.size || cached.hash !== hash) {
        this.hashCache.set(name, { mtime: after.mtime, size: after.size, hash });
        this.cacheDirty = true;
      }
      this.statHints.set(name, after);
    } else {
      this.invalidate(name);
    }
  }
  async hash(name) {
    this.checkActive(); this.path(name); await this.loadCache();
    const stat = this.statHints.has(name) ? this.statHints.get(name) : await this.adapter.stat(name);
    this.statHints.delete(name); // A listing stamp belongs to exactly one scan, never a later round.
    if (!stat) {
      if (this.hashCache.delete(name)) this.cacheDirty = true;
      return null;
    }
    if (stat.type !== 'file') throw new Error('文件路径被目录占用：' + name);
    if (stat.size > MOBILE_LIMIT) throw new Error('手机单个文件上限为 128 MiB：' + name);
    const cached = this.hashCache.get(name);
    const oldEnough = Number.isFinite(stat.mtime) && Date.now() - stat.mtime >= 2000;
    if (!this.deep && !this.cacheWarm.has(name) && oldEnough && cached?.mtime === stat.mtime && cached.size === stat.size) return cached.hash;
    const value = await super.read(name, MOBILE_LIMIT, stat);
    const hash = await this.hashOf(value);
    if (Number.isFinite(stat.mtime) && stat.size === value.length) {
      const next = { mtime: stat.mtime, size: stat.size, hash };
      if (!cached || cached.mtime !== next.mtime || cached.size !== next.size || cached.hash !== hash) {
        this.hashCache.set(name, next); this.cacheDirty = true;
      }
    } else if (this.hashCache.delete(name)) this.cacheDirty = true;
    return hash;
  }
  async flush() {
    await this.loadCache();
    // CAS invalidates the old signature. Read the actual saved file once, including
    // any edit that followed CAS, so a later idle scan need not warm the whole vault.
    for (const name of [...this.cacheWarm]) {
      await this.hash(name);
      this.cacheWarm.delete(name);
    }
    if (!this.cacheDirty) return;
    await this.mkdir(this.privateDir);
    const tmp = this.cacheFile + '.writing-' + randomUUID();
    await this.adapter.writeBinary(tmp, arrayBuffer(JSON.stringify({ version: 1, entries: [...this.hashCache] })));
    if (await this.adapter.exists(this.cacheFile)) await this.adapter.remove(this.cacheFile);
    await this.adapter.rename(tmp, this.cacheFile);
    this.cacheDirty = false;
  }
  async list() {
    this.checkActive();
    this.statHints.clear();
    const files = [];
    const directories = new Map();
    const visit = async dir => {
      const listed = await this.adapter.list(dir);
      const record = directoryRecord(); directories.set(dir, record);
      for (const p of listed.folders) {
        if ((dir ? !p.startsWith(dir + '/') : p.startsWith('/')) || p.slice(dir ? dir.length + 1 : 0).includes('/')) throw new Error('本地目录清单无效。');
        if (p.split('/').some(v => v.startsWith('.')) || p.split('/')[0].toLowerCase() === this.configDir.toLowerCase()) { record.blocked = true; continue; }
        this.path(p);
        record.folders.add(p);
        await visit(p);
      }
      for (const p of listed.files) {
        // Validate adapter output rather than accidentally scanning beyond the vault.
        if ((dir ? !p.startsWith(dir + '/') : p.startsWith('/')) || p.slice(dir ? dir.length + 1 : 0).includes('/')) throw new Error('本地目录清单无效。');
        if (p.split('/').some(v => v.startsWith('.')) || p.split('/')[0].toLowerCase() === this.configDir.toLowerCase()) { record.blocked = true; continue; }
        this.path(p);
        record.files.add(p);
        files.push(p);
      }
    };
    await visit('');
    await parallel(files, async p => {
      this.checkActive();
      const st = await this.adapter.stat(p);
      if (!st || st.type !== 'file') throw new Error('扫描期间文件发生变化，请重试。');
      if (st.size > MOBILE_LIMIT) throw new Error('手机单个文件上限为 128 MiB：' + p);
      this.statHints.set(p, st);
    }, 16);
    this.directorySnapshot = directories;
    return files;
  }
  async pruneEmptyDirectories(directories) {
    const ordered = [...new Set(directories)];
    for (const dir of ordered) this.path(dir); // Never accept root, hidden or configuration paths.
    // Some shipped Capacitor adapters ignore recursive=false. Checking emptiness
    // before a recursive removal cannot protect a file created in between.
    // Keep empty folders unless this exact adapter explicitly promises atomic,
    // nonrecursive removal; the native mobile adapter does not currently do so.
    this.directoryCleanupBlocked = ordered.length > 0 && this.adapter.supportsAtomicEmptyDirectoryRemoval !== true;
    if (this.directoryCleanupBlocked) return 0;
    ordered.sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b));
    const forget = dir => {
      for (const cached of this.confirmedDirectories) {
        if (cached === dir || cached.startsWith(dir + '/')) this.confirmedDirectories.delete(cached);
      }
    };
    const isFolder = async dir => {
      // A former ancestor may now be a file, or may already have disappeared.
      let prefix = '';
      for (const part of dir.split('/')) {
        prefix = prefix ? prefix + '/' + part : part;
        if ((await this.adapter.stat(prefix))?.type !== 'folder') { forget(prefix); return false; }
      }
      return true;
    };
    let removed = 0;
    for (const dir of ordered) {
      this.checkActive();
      try {
        if (!await isFolder(dir)) { forget(dir); continue; }
        const children = await this.adapter.list(dir);
        // Hidden files and unrelated empty child folders also prevent removal.
        if (children.files.length || children.folders.length) continue;
        // Native removal may succeed before a lost response or background pause.
        // Drop mkdir hints before attempting it, including on that failure path.
        forget(dir);
        this.checkActive();
        await this.adapter.rmdir(dir, false); // Atomic empty-only removal protects a newly created child.
        removed++;
      } catch (error) {
        this.checkActive();
        if (!await isFolder(dir)) { forget(dir); continue; }
        const children = await this.adapter.list(dir);
        if (children.files.length || children.folders.length) continue;
        throw new Error('文件同步已保存，空目录清理未完成，请重试：' + dir);
      }
    }
    return removed;
  }
  validateDirectory(dir) { this.path(dir); }
  async inspectDirectories(dir) {
    this.path(dir); this.checkActive();
    const records = new Map();
    const visit = async name => {
      this.path(name); this.checkActive();
      if ((await this.adapter.stat(name))?.type !== 'folder') return false;
      const record = directoryRecord(); records.set(name, record);
      const listed = await this.adapter.list(name);
      for (const p of listed.folders) {
        if (!p.startsWith(name + '/') || p.slice(name.length + 1).includes('/')) throw new Error('本地目录清单无效。');
        if (p.split('/').some(v => v.startsWith('.'))) { record.blocked = true; continue; }
        record.folders.add(p); if (!await visit(p)) record.blocked = true;
      }
      for (const p of listed.files) {
        if (!p.startsWith(name + '/') || p.slice(name.length + 1).includes('/')) throw new Error('本地目录清单无效。');
        if (p.split('/').some(v => v.startsWith('.'))) { record.blocked = true; continue; }
        record.files.add(p);
      }
      return true;
    };
    return await visit(dir) ? records : null;
  }
  forgetDirectoryHints(dir) {
    for (const cached of this.confirmedDirectories) if (cached === dir || cached.startsWith(dir + '/')) this.confirmedDirectories.delete(cached);
  }
  async finish() {
    if (!await this.adapter.exists(this.transaction)) return;
    const done = this.transaction + '-done-' + randomUUID();
    await this.adapter.rename(this.transaction, done);
    await this.adapter.rmdir(done, true);
  }
  async recover(restoreStaged) {
    this.checkActive();
    if (!await this.adapter.exists(this.transaction)) return;
    const meta = await super.read(this.transaction + '/intent.json');
    const previous = await super.read(this.transaction + '/previous');
    if (meta === null) {
      if (previous !== null) throw new Error('本地恢复记录不完整；请保留 local-state。');
      await this.finish(); return;
    }
    const tx = JSON.parse(text(meta)); this.path(tx.name);
    this.invalidate(tx.name);
    for (const h of [tx.expected, tx.next]) if (h !== null && !/^[a-f0-9]{64}$/.test(h)) throw new Error('恢复记录校验失败。');
    const actual = await this.read(tx.name);
    if (previous !== null && await this.hashOf(previous) !== tx.expected) {
      if (actual === null) await this.copyAbsent(this.transaction + '/previous', tx.name);
      if (await this.hash(tx.name) !== await this.hashOf(previous)) throw new Error('检测到并发写入；另一份内容保存在 ' + this.transaction + '/previous');
      await this.finish(); return;
    }
    // With no moved original, an interrupted update was never applied. Keep any
    // user deletion or new contents. For a new file, exclusive copy is safe.
    if (actual === null && (previous !== null || tx.expected === null) && tx.next !== null) {
      const stagePath = this.transaction + '/next';
      let staged;
      try { staged = await super.read(stagePath); }
      catch (error) {
        // Some native missing-file errors have localized messages and no ENOENT.
        // Only the private transaction listing may establish absence here; never
        // reinterpret a vault read or a present-but-unreadable file as deletion.
        const listing = await this.adapter.list(this.transaction);
        if (listing.files.includes(stagePath) || listing.folders.includes(stagePath)) throw error;
        staged = null;
      }
      if (staged === null && restoreStaged) {
        this.checkActive();
        const value = await restoreStaged({ name: tx.name, expected: tx.expected, next: tx.next });
        this.checkActive();
        if (value === null || bytes(value).length > MOBILE_LIMIT || await this.hashOf(value) !== tx.next) {
          throw new Error('远端待恢复内容校验失败；已保留本地恢复记录。');
        }
        const current = await super.read(this.transaction + '/intent.json');
        if (current === null || text(current) !== text(meta)) throw new Error('本地恢复记录已变化；已停止恢复。');
        await this.writeFresh(stagePath, value);
        staged = value;
      }
      if (await this.hashOf(staged) !== tx.next) throw new Error('本地待恢复内容校验失败。');
      const slash = tx.name.lastIndexOf('/'); if (slash >= 0) await this.mkdir(tx.name.slice(0, slash));
      if (this.guard(tx.name, previous)) await this.copyAbsent(this.transaction + '/next', tx.name);
      else if (previous !== null) await this.copyAbsent(this.transaction + '/previous', tx.name);
    }
    await this.finish();
  }
  async compareAndSet(name, expected, next) {
    this.path(name);
    this.invalidate(name);
    try { return await this.applyFile(name, expected, next); }
    finally { this.invalidate(name); }
  }
  async applyFile(name, expected, next) {
    this.path(name); this.checkActive(); await this.recover();
    if (next !== null && bytes(next).length > MOBILE_LIMIT) throw new Error('手机单个文件上限为 128 MiB。');
    const before = await this.read(name);
    if (await this.hashOf(before) !== expected || !this.guard(name, before)) return false;
    const nextHash = await this.hashOf(next);
    if (nextHash === expected) return true;
    await this.mkdir(this.privateDir);
    await this.adapter.mkdir(this.transaction);
    if (next !== null) await this.writeFresh(this.transaction + '/next', next, nextHash);
    await this.writeFresh(this.transaction + '/intent.json', JSON.stringify({ name, expected, next: nextHash }));
    this.checkActive();
    const checked = await this.read(name);
    if (await this.hashOf(checked) !== expected || !this.guard(name, checked)) { await this.finish(); return false; }
    if (before !== null) {
      await this.adapter.rename(name, this.transaction + '/previous');
      if (await this.hashOf(await super.read(this.transaction + '/previous')) !== expected) { await this.recover(); return false; }
    }
    if (next !== null) {
      const slash = name.lastIndexOf('/'); if (slash >= 0) await this.mkdir(name.slice(0, slash));
      if (!await this.copyAbsent(this.transaction + '/next', name)) { await this.recover(); return false; }
    }
    await this.finish();
    return true;
  }
}
module.exports = { MOBILE_LIMIT, DOWNLOAD_CHUNK, MOBILE_TIMEOUT_MS, MOBILE_BLOB_TIMEOUT_MS, mobileRequest, MobileVault, MobileState };

},
"node-request":function(module,exports,require){
'use strict';
const http = require('node:http');
const https = require('node:https');
// No automatic redirect (including same-host redirects). Never send a Basic
// credential to a location returned in a response or use a server href for GET.
function nodeRequest({ url, method, headers, body, limit }) {
  return new Promise((resolve, reject) => {
    let timer;
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(url, { method, headers, rejectUnauthorized: true }, res => {
      const chunks = [];
      let length = 0;
      res.on('data', chunk => {
        length += chunk.length;
        if (length > limit) req.destroy(new Error('response size'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        if (!res.complete) return reject(new Error('incomplete response'));
        resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers });
      });
    });
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    timer = setTimeout(() => req.destroy(new Error('deadline')), 10 * 60_000);
    req.setTimeout(60_000, () => req.destroy(new Error('idle timeout')));
    req.end(body);
  });
}

module.exports = { nodeRequest };

},
"plugin":function(module,exports,require){
'use strict';
// Adapted from leopard530/obsidian-sync-webdav: onload commands, ribbon,
// status bar and debounced vault events. Every trigger now uses the same engine.
const { Plugin, PluginSettingTab, Setting, SecretComponent, Notice, Modal, Platform, requestUrl } = require('obsidian');
const { text, sha256 } = require('./bytes');
const { MobileVault, MobileState, mobileRequest } = require('./mobile');
const { SyncEngine } = require('./engine');
const { SyncScheduler } = require('./scheduler');
const { AdaptiveDavRemote: DavRemote } = require('./sharded');
const { assertRecoverableTrash } = require('./deletion');
const { underDirectory } = require('./directories');
const { createConfirmationModal, confirmationKeys, confirmationCount } = require('./confirmations');
const ConfirmationModal = createConfirmationModal({ Modal, Notice, Setting });

const defaults = { url: '', username: '', secret: '', device: Platform.isMobile ? (Platform.isIosApp ? 'iPhone' : 'Android') : require('node:os').hostname().split('.')[0], auto: false, mobileDebounceSeconds: 3, autoCleanEmptyDirectories: true, retainedEmptyDirectories: [] };
const activeVaults = Symbol.for('obsidian-webdav-versions.active');

class ResolveModal extends Modal {
  constructor(app, file, resolve) { super(app); this.file = file; this.resolve = resolve; }
  onOpen() {
    this.titleEl.setText('采用当前版本');
    this.contentEl.createEl('p', { text: '各设备将以「' + this.file + '」的已保存内容作为正文，其他已知冲突副本将从笔记列表收起。原版本仍保存在飞牛上。' });
    new Setting(this.contentEl)
      .addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => b.setCta().setButtonText('采用此版本').onClick(() => { this.close(); void this.resolve(); }));
  }
}

class SyncSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const el = this.containerEl;
    el.empty();
    const p = this.plugin;
    const draft = { ...p.settings };
    new Setting(el).setName('飞牛 WebDAV 版本同步 · ' + p.manifest.version)
      .setDesc('更新请用 BRAT 或覆盖 main.js 与 manifest.json，不要卸载重装').setHeading();
    new Setting(el).setName('同步状态').setDesc(p.lastError || p.statusMessage || '就绪')
      .addButton(b => b.setButtonText('立即同步').onClick(async () => { await p.run('sync', true); this.display(); }))
      .addButton(b => b.setButtonText('查看详情').onClick(() => p.openStatus()));
    new Setting(el).setName(`已保留 ${p.settings.retainedEmptyDirectories.length} 个空文件夹`)
      .setDesc('仅本机生效。重置后，下次全量同步会重新识别。')
      .addButton(b => b.setButtonText('重置').onClick(async () => {
        if (await p.saveRetainedDirectories([], true)) this.display();
      }));
    if (p.result?.emptyDirectories?.length) {
      new Setting(el).setName(`发现 ${p.result.emptyDirectories.length} 个可清理的空文件夹`)
        .setDesc('打开确认窗口逐项清理或保留。')
        .addButton(b => b.setButtonText('查看并清理').onClick(() => p.openConfirmations()));
    }
    if (Platform.isMobile) el.createEl('p', { text: '手机测试版：单个文件最多 128 MiB；首次接入先使用独立测试库，保持应用在前台。' });
    new Setting(el).setName('WebDAV 文件夹地址').setDesc('填写各设备共用的专用文件夹的完整 HTTPS 地址。请先在飞牛中建好该文件夹。')
      .addText(t => t.setPlaceholder('https://nas.example/笔记同步/').setValue(draft.url).onChange(v => { draft.url = v.trim(); }));
    new Setting(el).setName('用户名').addText(t => t.setValue(draft.username).onChange(v => { draft.username = v.trim(); }));
    new Setting(el).setName('WebDAV 密码').setDesc('在本机 Obsidian 的密钥存储中选择或新建一个密码。')
      .addComponent(container => new SecretComponent(this.app, container).setValue(draft.secret).onChange(v => { draft.secret = v; }));
    new Setting(el).setName('设备名称').setDesc('用于辨认冲突副本，例如 iPhone、MacBook 或 Mac mini。')
      .addText(t => t.setValue(draft.device).onChange(v => { draft.device = v.trim(); }));
    new Setting(el).setName('自动同步').setDesc(`首次与长时离开后回到前台时全量同步；文件变更后手机等待 ${draft.mobileDebounceSeconds ?? 3} 秒、桌面等待 5 秒。空闲轮询从 60 秒逐步延长至 300 秒，每 10 分钟全量检查。首次配置先手动同步，手机请等到已同步再离开。`)
      .addToggle(t => t.setValue(draft.auto).onChange(v => { draft.auto = v; }));
    if (Platform.isMobile) {
      new Setting(el).setName('手机端编辑后同步等待（秒）').setDesc('范围 2–30 秒，默认 3 秒。改短可让编辑完更快同步，降低切后台中断概率。')
        .addText(t => t.setPlaceholder('3').setValue(String(draft.mobileDebounceSeconds ?? 3)).onChange(v => { draft.mobileDebounceSeconds = v.trim(); }));
      new Setting(el).setName('自动清理同步移除后变空的文件夹').setDesc('当其他设备删除或移走文件导致手机文件夹变空时，先检查系统/Obsidian 回收站设置，通过可恢复回收站安全移除。')
        .addToggle(t => t.setValue(draft.autoCleanEmptyDirectories !== false).onChange(v => { draft.autoCleanEmptyDirectories = v; }));
    }
    new Setting(el).addButton(b => b.setButtonText('测试连接').onClick(async () => {
      try { await p.remoteFor(draft).probe(); new Notice('已确认可读取 WebDAV 文件夹'); }
      catch (err) { new Notice('连接测试失败：' + err.message, 10000); }
    })).addButton(b => b.setButtonText('保存设置').setCta().onClick(async () => {
      try { await p.configure(draft); new Notice('已保存同步设置'); }
      catch (err) { new Notice(err.message, 10000); }
    }));
  }
}

module.exports = class WebDAVVersionsPlugin extends Plugin {
  async onload() {
    if (!this.app.secretStorage || !SecretComponent) throw new Error('请更新到 Obsidian 1.11.4 或更高版本。');
    this.settings = Object.assign({}, defaults, await this.loadData());
    this.settings.mobileDebounceSeconds = this.validMobileDebounceSeconds(this.settings.mobileDebounceSeconds);
    this.settings.autoCleanEmptyDirectories = this.settings.autoCleanEmptyDirectories !== false;
    this.settings.retainedEmptyDirectories = this.validRetainedDirectories(this.settings.retainedEmptyDirectories);
    this.directoryTokens = new Set();
    this.suppressedDirectoryDeletes = new Set();
    this.stopped = false;
    this.ready = false;
    this.drainingUntil = 0;
    this.pausedMidSync = false;
    this.lastFullRemoteAt = null;
    this.confirmationModal = null;
    this.lastPromptKeys = new Set();
    this.scheduler = new SyncScheduler({ mobile: Platform.isMobile,
      debounceMs: Platform.isMobile ? this.mobileDebounceMs() : 5_000,
      setTimeout: (fn, ms) => window.setTimeout(fn, ms), clearTimeout: timer => window.clearTimeout(timer),
      run: () => this.autoSync(), enabled: () => this.ready && this.settings.auto && !this.stopped, active: () => this.isActive() });
    this.status = this.addStatusBarItem();
    this.showStatus('就绪');
    this.status.addEventListener('click', () => this.run('sync', true));
    this.addRibbonIcon('refresh-cw', '飞牛 WebDAV：立即同步', () => this.run('sync', true));
    this.addCommand({ id: 'sync-now', name: '立即同步', callback: () => this.run('sync', true) });
    this.addCommand({ id: 'sync-deep', name: '深度校验同步', callback: () => this.run('deep', true) });
    this.addCommand({ id: 'sync-status', name: '查看同步状态', callback: () => this.openStatus() });
    this.addCommand({ id: 'show-conflicts', name: '查看同步冲突', callback: () => this.openConfirmations() });
    this.addCommand({ id: 'resolve-current', name: '采用当前文件解决冲突', checkCallback: checking => {
      const file = this.app.workspace.getActiveFile();
      if (!file) return false;
      if (!checking) new ResolveModal(this.app, file.path, () => this.run('resolve', true, file.path)).open();
      return true;
    } });
    this.addSettingTab(new SyncSettings(this.app, this));

    for (const event of ['create', 'modify', 'rename', 'delete']) {
      this.registerEvent(this.app.vault.on(event, (file, previous) => {
        this.noteDirectoryEvent(file.path, event === 'rename' ? previous : null);
        if (event === 'delete' && Array.isArray(file.children) && this.suppressedDirectoryDeletes.has(file.path)) return;
        const paths = [file.path, ...(event === 'rename' && previous ? [previous] : [])].filter(path => this.visible(path));
        // A folder rename may have no per-file events; rescan its descendants.
        if (paths.length) this.scheduler.change(Array.isArray(file.children) ? [] : paths, { full: Array.isArray(file.children) });
      }));
    }
    this.registerDomEvent(window, 'online', () => { this.scheduler.resetPoll(); this.schedule(1000); });
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState !== 'hidden' && this.isActive()) {
        this.drainingUntil = 0;
        const resumeFast = this.pausedMidSync;
        this.pausedMidSync = false;
        this.scheduler.foreground();
        if (resumeFast) this.scheduler.schedule(300);
      } else if (Platform.isMobile) {
        this.drainingUntil = this.busy ? Date.now() + 4_000 : 0;
        this.scheduler.background();
      }
    });
    this.app.workspace.onLayoutReady(() => { this.ready = true; this.scheduler.resetPoll(); this.schedule(1200); });
  }
  validMobileDebounceSeconds(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 3;
    return Math.min(30, Math.max(2, Math.round(n)));
  }
  mobileDebounceMs() {
    return this.validMobileDebounceSeconds(this.settings.mobileDebounceSeconds) * 1000;
  }
  visible(name) {
    const parts = name.split('/');
    return parts[0] !== this.app.vault.configDir && parts.every(p => p && !p.startsWith('.'));
  }
  validRetainedDirectories(paths) {
    return [...new Set((Array.isArray(paths) ? paths : []).filter(p => typeof p === 'string' &&
      !/[\\\u0000-\u001f]/.test(p) && !/^[A-Za-z]:/.test(p) && this.visible(p) &&
      p.split('/')[0].normalize('NFC').toLowerCase() !== this.app.vault.configDir.normalize('NFC').toLowerCase()))].sort();
  }
  remoteFor(s) {
    if (!s.url || !s.username || !s.secret || !s.device) throw new Error('请先填写地址、用户名、密钥和设备名称。');
    if (s.device.length > 64 || /[\u0000-\u001f]/.test(s.device)) throw new Error('请使用简短的设备名称。');
    const password = this.app.secretStorage.getSecret(s.secret);
    if (!password) throw new Error('本机尚未配置所选 WebDAV 密码。');
    return new DavRemote({ url: s.url, username: s.username, password, accel: true, ...(Platform.isMobile ? { request: mobileRequest(requestUrl, () => this.engineActive()) } : {}) });
  }
  async configure(draft) {
    if (this.busy || this.configuring) throw new Error('请等当前操作完成再保存设置。');
    this.configuring = true;
    try {
      this.remoteFor(draft);
      const settings = { ...draft,
        mobileDebounceSeconds: this.validMobileDebounceSeconds(draft.mobileDebounceSeconds),
        autoCleanEmptyDirectories: draft.autoCleanEmptyDirectories !== false,
        retainedEmptyDirectories: this.settings.retainedEmptyDirectories };
      await this.saveData(settings);
      this.settings = settings;
      this.scheduler.debounceMs = Platform.isMobile ? this.mobileDebounceMs() : 5_000;
      this.engine = null;
      this.result = null;
      this.confirmationModal?.close();
      this.lastPromptKeys = new Set();
      this.lastError = '';
      this.lastFullRemoteAt = null;
      this.showStatus('就绪');
      this.scheduler.reset();
      this.schedule();
    } finally { this.configuring = false; }
  }
  editorMatches(name, bytes) {
    if (this.stopped) return false;
    // A buffer with unsaved typing may be newer than the filesystem snapshot.
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (view.file?.path === name && view.getMode?.() === 'source' && view.editor) {
        if (!bytes) return false;
        try {
          if (view.editor.getValue() !== text(bytes).replace(/\r\n/g, '\n')) return false;
        } catch { return false; }
      }
    }
    return true;
  }
  getEngine() {
    if (this.engine) return this.engine;
    const s = this.settings;
    const remote = this.remoteFor(s);
    const guard = (p, b) => this.editorMatches(p, b);
    let local, state;
    if (Platform.isMobile) {
      local = new MobileVault(this.app.vault.adapter, this.app.vault.configDir, guard, () => this.engineActive());
      state = new MobileState(this.app.vault.adapter, local.privateDir, s.url, s.username);
    } else {
      const { DiskVault, DiskState } = require('./local');
      local = new DiskVault(this.app.vault.adapter.getBasePath(), this.app.vault.configDir, guard);
      state = new DiskState(local.privateDir, s.url, s.username);
    }
    this.engine = new SyncEngine({ remote, local, state, device: s.device,
      retainedDirectories: () => this.settings.retainedEmptyDirectories });
    return this.engine;
  }
  schedule(delay) { this.scheduler.schedule(delay); }
  autoSync() { if (this.ready && this.settings.auto && this.isActive() && !this.busy) return this.run('sync', false); }
  isActive() { return !this.stopped && (!Platform.isMobile || document.visibilityState !== 'hidden'); }
  engineActive() { return this.isActive() || (!this.stopped && Platform.isMobile && this.busy && Date.now() < this.drainingUntil); }
  openConfirmations() {
    if (this.confirmationModal) return;
    this.lastPromptKeys = confirmationKeys(this.result);
    this.confirmationModal = new ConfirmationModal(this);
    this.confirmationModal.open();
  }
  updateConfirmations() {
    const keys = confirmationKeys(this.result);
    if (this.confirmationModal) {
      this.lastPromptKeys = keys;
      this.confirmationModal.setResult(this.result);
    } else if ([...keys].some(key => !this.lastPromptKeys.has(key))) this.openConfirmations();
  }
  canRunDecisions(actions) {
    try {
      if (!this.isActive()) throw new Error('请保持 Obsidian 在前台再确认。');
      if (actions.some(a => ['stale-delete', 'conflict-delete'].includes(a.kind))) assertRecoverableTrash(this.app);
      return true;
    } catch (error) { new Notice(error.message, 10000); return false; }
  }
  fileStamp(file) {
    const s = file?.stat;
    return s && Number.isFinite(s.mtime) && Number.isFinite(s.ctime) && Number.isSafeInteger(s.size)
      ? JSON.stringify([s.mtime, s.ctime, s.size]) : null;
  }
  trashTokenCurrent(token) {
    return this.isActive() && this.app.vault.getAbstractFileByPath(token.physical) === token.file &&
      token.file.path === token.physical && this.fileStamp(token.file) === token.stamp &&
      this.scheduler.dirty.get(token.physical) === token.generation && this.editorMatches(token.physical, token.data);
  }
  async trashToken(physical, hash) {
    const file = this.app.vault.getAbstractFileByPath(physical);
    if (!file || file.path !== physical || Array.isArray(file.children)) return null;
    const stamp = this.fileStamp(file);
    if (stamp === null) return null;
    const generation = this.scheduler.dirty.get(physical);
    const data = await this.getEngine().local.read(physical);
    if (data === null || await sha256(data) !== hash) return null;
    const token = { physical, file, stamp, generation, data };
    return this.trashTokenCurrent(token) ? token : null;
  }
  async canTrash(physical, hash) { return !!await this.trashToken(physical, hash); }
  async trashConfirmed(physical, hash) {
    const token = await this.trashToken(physical, hash);
    // Check again after the await: editor changes, renames, a new file object,
    // host stat updates and newer event generations invalidate this permission.
    if (!token || !this.trashTokenCurrent(token)) return false;
    // Keep the preference check adjacent to the actual API call. A batch must
    // stop using trashFile if the user switches to permanent deletion midway.
    assertRecoverableTrash(this.app);
    await this.app.fileManager.trashFile(token.file);
    this.getEngine().local.invalidate?.(physical);
    return true;
  }
  noteDirectoryEvent(path, previous) {
    for (const token of this.directoryTokens) {
      if ([path, previous].some(p => p && (underDirectory(p, token.path) || underDirectory(token.path, p)))) token.changed = true;
    }
  }
  beginDirectoryTrash(path) {
    const token = { path, file: this.app.vault.getAbstractFileByPath(path), changed: false };
    this.directoryTokens.add(token); return token;
  }
  directoryTrashCurrent(token) {
    return !!token && !token.changed && this.isActive() && document.visibilityState !== 'hidden' &&
      Array.isArray(token.file?.children) && token.file.path === token.path &&
      this.app.vault.getAbstractFileByPath(token.path) === token.file &&
      !this.app.workspace.getLeavesOfType('markdown').some(leaf => leaf.view?.file && underDirectory(leaf.view.file.path, token.path));
  }
  async trashEmptyDirectory(path, token, inspect) {
    if (!this.directoryTrashCurrent(token)) return false;
    // The second subtree listing is adjacent to the final synchronous token and
    // preference checks. The remaining native-call race is recoverable in trash.
    if (!await inspect() || !this.directoryTrashCurrent(token)) return false;
    assertRecoverableTrash(this.app);
    this.getEngine().local.forgetDirectoryHints?.(path);
    // 1.15.1 returns false when OS trash refuses; older public versions resolve
    // void on success. A refusal must not be reported as a cleaned directory.
    return await this.app.fileManager.trashFile(token.file) !== false;
  }
  async autoTrashEmptyDirectory(path, inspect) {
    try { assertRecoverableTrash(this.app); }
    catch { return false; }
    const token = this.beginDirectoryTrash(path);
    this.suppressedDirectoryDeletes.add(path);
    try { return await this.trashEmptyDirectory(path, token, inspect); }
    catch { return false; }
    finally {
      this.suppressedDirectoryDeletes.delete(path);
      this.directoryTokens.delete(token);
    }
  }
  async saveRetainedDirectories(paths, reset = false) {
    if (this.busy || this.configuring) { new Notice('请等当前操作完成再保留或重置。'); return false; }
    const retainedEmptyDirectories = this.validRetainedDirectories(reset ? [] : [...this.settings.retainedEmptyDirectories, ...paths]);
    this.configuring = true;
    try {
      const settings = { ...this.settings, retainedEmptyDirectories };
      await this.saveData(settings); this.settings = settings; return true;
    } finally { this.configuring = false; }
  }
  async runDirectories(paths, keep = false) {
    if (!this.isActive() || document.visibilityState === 'hidden' || !this.ready || this.busy || this.configuring) return;
    const lock = globalThis[activeVaults] ||= new Set(), key = this.app.vault.adapter;
    if (lock.has(key)) { new Notice('正在同步，请等待完成'); return; }
    lock.add(key); this.busy = true; this.scheduler.pause(); this.scheduler.running = true;
    try {
      const engine = this.getEngine();
      let outcome;
      if (keep) {
        const emptyDirectories = await engine.retainDirectories(paths, async accepted => {
          const settings = { ...this.settings, retainedEmptyDirectories: this.validRetainedDirectories([...this.settings.retainedEmptyDirectories, ...accepted]) };
          await this.saveData(settings); this.settings = settings;
        });
        outcome = { emptyDirectories }; new Notice(`已保留 ${paths.length} 个空文件夹，仅本机生效。`);
      } else {
        outcome = await engine.cleanDirectories(paths, {
          begin: path => this.beginDirectoryTrash(path), finish: token => this.directoryTokens.delete(token),
          trash: (path, token, inspect) => this.trashEmptyDirectory(path, token, inspect),
        });
        new Notice(`已清理 ${outcome.cleaned.length} 个空文件夹，跳过 ${outcome.skipped.length} 个。内容、编辑器或同步状态已变化的目录会保留。`, 10000);
      }
      if (this.result) this.result = { ...this.result, emptyDirectories: outcome.emptyDirectories };
      this.updateConfirmations(); return outcome;
    } catch (error) { new Notice('空文件夹处理未完成：' + error.message, 10000); }
    finally {
      this.busy = false; lock.delete(key); this.scheduler.running = false; this.scheduler.armPoll();
      if (this.scheduler.fullRequested > this.scheduler.fullCompleted || this.scheduler.eventDirty.size) this.scheduler.schedule(1000);
    }
  }
  openStatus() {
    const modal = new Modal(this.app);
    modal.titleEl.setText('飞牛同步状态');
    modal.contentEl.createEl('p', { text: this.statusMessage || '就绪' });
    if (this.lastError) modal.contentEl.createEl('p', { text: this.lastError });
    if (this.result) {
      const r = this.result;
      modal.contentEl.createEl('p', { text: `最近一轮：上传 ${r.uploaded}，下载 ${r.downloaded}，删除 ${r.deleted}，冲突 ${r.conflicts}，待处理 ${r.deferred}。` });
      if (r.cleanedDirectories) modal.contentEl.createEl('p', { text: `已清理空文件夹 ${r.cleanedDirectories} 个。` });
      const waiting = confirmationCount(r);
      if (waiting) modal.contentEl.createEl('p', { text: `有 ${waiting} 个文件等待确认。请打开“查看同步冲突”处理。` });
      if (r.emptyDirectories?.length) modal.contentEl.createEl('p', { text: `有 ${r.emptyDirectories.length} 个空文件夹可清理。请打开“查看同步冲突”。` });
      if (r.directoryCleanupBlocked) modal.contentEl.createEl('p', { text: '手机空文件夹不会自动清理；请在“查看同步冲突”的空文件夹组中确认清理。' });
    }
    if (this.result?.stats) {
      const s = this.result.stats;
      modal.contentEl.createEl('p', { text: `${s.fastRemote ? '快速增量' : (s.full ? '全量' : '增量')}同步：耗时 ${s.durationMs} 毫秒，读取库内文件 ${s.vaultReads} 次，内容及状态哈希 ${s.hashBytes} 字节，HTTP 请求 ${s.httpRequests} 次。` });
    }
    modal.contentEl.createEl('p', { text: `当前轮询间隔：${this.scheduler.pollIntervalMs / 1000} 秒。` });
    new Setting(modal.contentEl).addButton(b => b.setButtonText('立即同步').onClick(async () => { modal.close(); await this.run('sync', true); this.openStatus(); }));
    modal.open();
  }
  showStatus(message) {
    this.statusMessage = message;
    this.status.setText('WebDAV · ' + message);
    this.status.setAttribute('aria-label', this.lastError || message);
  }
  async run(mode, notify, file) {
    if (!this.isActive() || !this.ready || this.configuring) return;
    if (mode === 'decide' && !this.canRunDecisions(file)) return;
    const lock = globalThis[activeVaults] ||= new Set();
    const key = this.app.vault.adapter;
    if (lock.has(key)) { if (notify) new Notice('正在同步，请等待完成'); return; }
    lock.add(key);
    this.busy = true;
    const ticket = this.scheduler.begin({ manual: notify, deep: mode === 'deep', resolve: mode === 'resolve' });
    const liveMobileNotice = Platform.isMobile && typeof Notice.prototype?.setMessage === 'function' && typeof Notice.prototype?.hide === 'function';
    let progressNotice = null;
    let wakeLock = null;
    let lastNoticePhase = '';
    let lastNoticeAt = 0;
    const updateProgress = info => {
      if (this.stopped || !info) return;
      let textLabel = '同步中';
      if (info.phase === 'list') textLabel = '正在检查远端清单…';
      else if (info.phase === 'list-accel') textLabel = '正在检查快速增量通道…';
      else if (info.phase === 'list-snapshot') textLabel = '正在下载历史版本快照…';
      else if (info.phase === 'list-buckets' && info.total > 0) textLabel = `正在检查远端目录 ${info.done}/${info.total}…`;
      else if (info.phase === 'list-revisions' && info.total > 0) textLabel = `正在同步历史版本 ${info.done}/${info.total}…`;
      else if (info.phase === 'scan') textLabel = '正在扫描本地笔记…';
      else if (info.phase === 'upload' && info.total > 0) textLabel = `正在上传 ${info.done}/${info.total}…`;
      else if (info.phase === 'download' && info.total > 0) textLabel = `正在下载 ${info.done}/${info.total}…`;
      else if (info.phase === 'cleanup') textLabel = '正在清理空文件夹…';
      const now = Date.now();
      const finished = info.total > 0 && info.done >= info.total;
      if (info.phase === lastNoticePhase && !finished && now - lastNoticeAt < 120) return;
      lastNoticePhase = info.phase;
      lastNoticeAt = now;
      if (this.isActive()) this.showStatus(textLabel);
      const showAutoNotice = (info.total > 0 && (info.phase === 'upload' || info.phase === 'download')) ||
        (info.phase === 'list-revisions' && info.total >= 20);
      if (liveMobileNotice && (notify || showAutoNotice)) {
        if (!progressNotice) progressNotice = new Notice('WebDAV：' + textLabel, 0);
        else progressNotice.setMessage('WebDAV：' + textLabel);
      }
    };
    try {
      this.showStatus('同步中');
      if (liveMobileNotice && notify) progressNotice = new Notice('WebDAV：正在同步…', 0);
      if (Platform.isMobile && typeof navigator !== 'undefined' && typeof navigator?.wakeLock?.request === 'function') {
        wakeLock = await navigator.wakeLock.request('screen').catch(() => null);
      }
      if (this.app.plugins?.enabledPlugins?.has('obsidian-sync-webdav')) throw new Error('请先停用旧版 WebDAV Sync，再运行版本同步。');
      const engine = this.getEngine();
      if (mode === 'resolve' && !this.editorMatches(file, await engine.local.read(file))) {
        throw new Error('这篇笔记还有正在保存的修改，请稍后再采用此版本。');
      }
      const allowFastRemote = mode === 'sync' && !ticket.deep && this.lastFullRemoteAt !== null && Date.now() - this.lastFullRemoteAt < 600_000;
      const r = mode === 'decide' ? await engine.confirm(file, {
        canTrash: (physical, hash) => this.canTrash(physical, hash),
        trash: (physical, hash) => this.trashConfirmed(physical, hash),
      }) : mode === 'resolve' ? await engine.resolve(file) : await engine.sync({
        full: ticket.full,
        dirty: ticket.dirty,
        deep: ticket.deep,
        allowFastRemote,
        autoTrashDirectory: Platform.isMobile && this.settings.autoCleanEmptyDirectories
          ? (dir, inspect) => this.autoTrashEmptyDirectory(dir, inspect)
          : undefined,
        onProgress: updateProgress,
      });
      this.scheduler.complete(ticket, r);
      this.pausedMidSync = false;
      if (!r.stats?.fastRemote && (mode === 'sync' || mode === 'deep')) this.lastFullRemoteAt = Date.now();
      if (r.stats) r.stats.pollIntervalMs = this.scheduler.pollIntervalMs;
      this.result = r;
      this.lastError = '';
      const waiting = confirmationCount(r);
      const message = waiting ? `有 ${waiting} 个文件等待确认` : r.deferred ? '有更改待下轮同步' : r.conflicts ? '有 ' + r.conflicts + ' 组冲突' : '已同步';
      if (!this.stopped) this.showStatus(message);
      if (notify && !this.stopped) {
        const toast = waiting === 0 && !r.deferred && !r.conflicts && r.emptyDirectories?.length
          ? `${message}（另有 ${r.emptyDirectories.length} 个空文件夹可清理）`
          : message;
        new Notice(toast);
      } else if (liveMobileNotice && !this.stopped && (r.uploaded + r.downloaded + r.deleted + (r.cleanedDirectories || 0) > 0)) {
        new Notice(`WebDAV：已同步（↑${r.uploaded} ↓${r.downloaded} 删${r.deleted}）`, 2500);
      }
      if (mode === 'decide' && !this.stopped) new Notice(`${r.trashedFiles ? `已将 ${r.trashedFiles} 个文件移入回收站；` : ''}已处理 ${r.appliedDecisions || 0} 个，跳过 ${(r.skippedDecisions || []).length} 个。跳过的条目可能已有内容、编辑器或同步状态变化。`, 10000);
      if (!this.stopped) this.updateConfirmations();
      return r;
    } catch (err) {
      const message = String(err?.message || err);
      const backgroundPaused = Platform.isMobile && !this.isActive() && /应用已暂停|返回 Obsidian 前台|同步已暂停/.test(message);
      if (backgroundPaused) {
        this.scheduler.suspend();
        this.pausedMidSync = true;
        if (!this.stopped) this.showStatus('待回到前台继续');
        return;
      }
      if (mode === 'sync' && !ticket.deep && this.lastFullRemoteAt !== null && Date.now() - this.lastFullRemoteAt < 600_000) {
        this.lastFullRemoteAt = null;
      }
      this.scheduler.fail(ticket);
      if (this.stopped) return;
      if (notify || this.lastError !== message) new Notice('WebDAV：' + message, 10000);
      this.lastError = message;
      this.showStatus('同步暂停');
    } finally {
      progressNotice?.hide?.();
      wakeLock?.release?.().catch?.(() => {});
      this.drainingUntil = 0;
      this.busy = false;
      lock.delete(key);
    }
  }
  onunload() {
    this.stopped = true;
    this.confirmationModal?.close();
    this.scheduler.stop();
  }
};

},
"protocol":function(module,exports,require){
'use strict';

const { digest, randomUUID, byteLength } = require('./bytes');

const HASH = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const SURROGATE = /[\uD800-\uDFFF]/u; // With /u, valid pairs are a single non-surrogate code point.
const CONFLICT = / \(sync-conflict /iu;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function isConflictPath(path) {
  return typeof path === 'string' && CONFLICT.test(path);
}

function safePath(path) {
  if (typeof path !== 'string' || !path || CONTROL.test(path) || SURROGATE.test(path) ||
      path.includes('\\') || /^[A-Za-z]:/u.test(path) || isConflictPath(path) || byteLength(path) > 4095) {
    throw new Error('Unsafe or reserved vault path: ' + JSON.stringify(path));
  }
  for (const part of path.split('/')) {
    if (!part || part.startsWith('.') || /[. ]$/u.test(part) || byteLength(part) > 255) {
      throw new Error('Unsafe vault path segment: ' + JSON.stringify(path));
    }
  }
  return path;
}

function checkText(value, name, maxBytes) {
  if (typeof value !== 'string' || !value.trim() || CONTROL.test(value) ||
      SURROGATE.test(value) || byteLength(value) > maxBytes) {
    throw new Error('Invalid revision ' + name);
  }
}

function revisionId({ path, parents, blob, device, nonce }) {
  return digest(JSON.stringify(['obsidian-webdav-versions/v1', path, parents, blob, device, nonce]));
}

const validated = new WeakSet();
function validateRevision(rev) {
  if (validated.has(rev)) return rev;
  if (!rev || typeof rev !== 'object' || Array.isArray(rev) ||
      Object.keys(rev).sort().join(',') !== 'blob,device,id,nonce,parents,path') {
    throw new Error('Invalid revision fields');
  }
  safePath(rev.path);
  checkText(rev.device, 'device', 256);
  checkText(rev.nonce, 'nonce', 256);
  if (!(rev.blob === null || (typeof rev.blob === 'string' && HASH.test(rev.blob)))) {
    throw new Error('Invalid revision blob digest');
  }
  if (!Array.isArray(rev.parents)) throw new Error('Invalid revision parents');
  for (let i = 0; i < rev.parents.length; i++) {
    const p = rev.parents[i];
    if (typeof p !== 'string' || !HASH.test(p) || (i > 0 && p <= rev.parents[i - 1])) {
      throw new Error('Invalid revision parent digest or ordering');
    }
  }
  if (rev.id !== revisionId(rev)) throw new Error('Revision checksum mismatch');
  Object.freeze(rev.parents); Object.freeze(rev); validated.add(rev);
  return rev;
}

function makeRevision({ path, parents = [], blob, device, nonce = randomUUID() }) {
  if (!Array.isArray(parents)) throw new Error('Invalid revision parents');
  const rev = { path, parents: [...new Set(parents)].sort(compare), blob, device, nonce };
  rev.id = revisionId(rev);
  return validateRevision(rev);
}

function indexRevisions(revisions) {
  const byId = new Map();
  const leaves = new Map();
  for (const rev of revisions) {
    validateRevision(rev);
    if (byId.has(rev.id)) continue;
    byId.set(rev.id, rev);
    if (!leaves.has(rev.path)) leaves.set(rev.path, new Set());
    leaves.get(rev.path).add(rev.id);
  }
  for (const rev of byId.values()) {
    for (const parent of rev.parents) {
      const base = byId.get(parent);
      if (!base) throw new Error('Missing parent revision: ' + parent);
      if (base.path !== rev.path) throw new Error('Parent belongs to a different logical path');
      leaves.get(rev.path).delete(parent);
    }
  }
  return { byId, leaves };
}

function headsFor(revisions, path) {
  safePath(path);
  // Filter before hashing: callers often ask about each locally modified file.
  const samePath = [];
  for (const rev of revisions) if (rev.path === path) samePath.push(rev);
  const { leaves } = indexRevisions(samePath);
  return [...(leaves.get(path) || [])].sort(compare);
}

function truncate(text, maxBytes) {
  let bytes = 0;
  let result = '';
  for (const ch of text) {
    bytes += byteLength(ch);
    if (bytes > maxBytes) break;
    result += ch;
  }
  return result;
}

function conflictName(path, rev) {
  const slash = path.lastIndexOf('/');
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  const label = truncate(rev.device.normalize('NFC').replace(/[^\p{L}\p{N}_-]+/gu, '-'), 28) || 'device';
  const suffix = ' (sync-conflict ' + label + ' ' + rev.id + ')' + extension;
  const budget = 255 - byteLength(suffix);
  const shortStem = truncate(stem, budget);
  if (!shortStem) throw new Error('Cannot represent a conflict filename for ' + path);
  const sibling = path.slice(0, slash + 1) + shortStem + suffix;
  if (byteLength(sibling) > 4095) throw new Error('Conflict path exceeds the supported length: ' + path);
  return sibling;
}

function folded(part) {
  // Conservative comparison for case-insensitive macOS volumes and decomposed Unicode.
  return part.normalize('NFD').toUpperCase().toLowerCase().normalize('NFD');
}

function registerPath(used, path) {
  let spelling = '';
  let key = '';
  const pieces = path.split('/');
  for (const [i, part] of pieces.entries()) {
    spelling += '/' + part;
    key += '/' + folded(part);
    const directory = i + 1 < pieces.length;
    const prior = used.get(key);
    if (prior && (!directory || !prior.directory || prior.spelling !== spelling)) {
      throw new Error('Vault path collision: ' + prior.spelling.slice(1) + ' / ' + path);
    }
    used.set(key, { spelling, directory });
  }
}

function project(revisions, index = indexRevisions(revisions)) {
  const { byId, leaves } = index;
  const used = new Map();
  const result = new Map();
  for (const path of [...leaves.keys()].sort(compare)) {
    const displayed = new Set();
    for (const id of [...leaves.get(path)].sort(compare)) {
      const rev = byId.get(id);
      // Keep tombstones and equal-content branches in the DAG, not as extra files.
      if (rev.blob === null || displayed.has(rev.blob)) continue;
      const conflict = displayed.size > 0;
      const physical = conflict ? conflictName(path, rev) : path;
      registerPath(used, physical);
      result.set(physical, { path, id, blob: rev.blob, conflict });
      displayed.add(rev.blob);
    }
  }
  return result;
}

module.exports = { indexRevisions, makeRevision, validateRevision, digest, project, headsFor, safePath, isConflictPath };

},
"scheduler":function(module,exports,require){
'use strict';
const BASE_POLL = 60_000, MAX_POLL = 300_000, FULL_INTERVAL = 600_000;

// Scheduling and dirty generations are separate from the sync engine. An event
// arriving after begin() must remain queued even when it names the same file.
class SyncScheduler {
  constructor({ mobile, debounceMs, now = () => Date.now(), setTimeout, clearTimeout, run, enabled, active }) {
    this.now = now; this.setTimeout = setTimeout; this.clearTimeout = clearTimeout;
    this.retryAt = null;
    this.run = run; this.enabled = enabled; this.active = active;
    this.debounceMs = Number.isFinite(debounceMs) ? debounceMs : (mobile ? 15_000 : 5_000);
    this.pollIntervalMs = BASE_POLL;
    this.dirty = new Map(); this.eventDirty = new Set(); this.deferredPaths = new Set();
    this.generation = 0; this.activity = 0;
    this.fullRequested = 1; this.fullCompleted = 0; this.lastFullAt = null;
    this.hiddenAt = null;
    this.running = false; this.stopped = false;
  }
  allowed() { return !this.stopped && this.enabled() && this.active(); }
  pause() {
    this.clearTimeout(this.changeTimer); this.clearTimeout(this.pollTimer);
    this.changeTimer = null; this.pollTimer = null;
  }
  stop() { this.stopped = true; this.pause(); }
  reset() {
    this.pause(); this.fullRequested++; this.lastFullAt = null;
    this.pollIntervalMs = BASE_POLL; this.activity++;
  }
  resetPoll() { this.retryAt = null; this.pollIntervalMs = BASE_POLL; this.armPoll(); }
  change(paths, { full = false } = {}) {
    if (full) this.fullRequested++;
    for (const path of paths) { this.dirty.set(path, ++this.generation); this.eventDirty.add(path); }
    this.activity++; this.pollIntervalMs = BASE_POLL;
    // An event may pull an armed poll forward to 60 s, but must never push it back.
    if (this.pollTimer == null || this.pollDueAt > this.now() + BASE_POLL) this.armPoll();
    this.schedule();
  }
  background() {
    this.hiddenAt = this.now();
    this.pause();
  }
  foreground({ fullThresholdMs = 300_000 } = {}) {
    const shortBackground = this.hiddenAt !== null && this.lastFullAt !== null && this.retryAt === null &&
      this.now() - this.hiddenAt < fullThresholdMs;
    this.hiddenAt = null;
    if (shortBackground) {
      this.activity++; this.resetPoll(); this.schedule(500);
    } else {
      this.fullRequested++; this.activity++; this.resetPoll(); this.schedule(1000);
    }
  }
  suspend() {
    this.running = false;
    this.pause();
  }
  schedule(delay = this.debounceMs) {
    this.clearTimeout(this.changeTimer); this.changeTimer = null;
    delay = Math.max(delay, (this.retryAt ?? 0) - this.now());
    this.dirtyDeadline = this.now() + delay;
    if (!this.allowed() || this.running) return;
    this.changeTimer = this.setTimeout(async () => {
      this.changeTimer = null;
      await this.dispatch();
    }, delay);
  }
  armPoll() {
    this.clearTimeout(this.pollTimer); this.pollTimer = null;
    if (!this.allowed() || this.running) return;
    const untilFull = this.lastFullAt === null ? this.pollIntervalMs : Math.max(0, this.lastFullAt + FULL_INTERVAL - this.now());
    const delay = Math.max(1000, Math.min(this.pollIntervalMs, untilFull), (this.retryAt ?? this.now()) - this.now());
    this.pollDueAt = this.now() + delay;
    this.pollTimer = this.setTimeout(async () => {
      this.pollTimer = null;
      await this.dispatch();
    }, delay);
  }
  async dispatch() {
    if (!this.allowed()) return;
    try { await this.run(); }
    finally { if (!this.running) this.armPoll(); }
  }
  begin({ manual = false, deep = false, resolve = false } = {}) {
    this.pause(); this.running = true; this.retryAt = null;
    return { full: manual || deep || resolve || this.lastFullAt === null || this.fullRequested > this.fullCompleted || this.now() - this.lastFullAt >= FULL_INTERVAL,
      dirty: [...this.dirty.keys()], deep, entries: new Map(this.dirty), fullRequested: this.fullRequested, activity: this.activity };
  }
  complete(ticket, result) {
    const deferred = new Set(result.deferredPaths || []);
    for (const [path, generation] of ticket.entries) {
      if (this.dirty.get(path) === generation) {
        // This event was observed by the completed round. A deferred result keeps
        // the path for polling, but only a newer event may request a debounce.
        this.eventDirty.delete(path);
        if (!deferred.has(path)) this.dirty.delete(path);
      }
    }
    for (const path of deferred) if (!this.dirty.has(path)) this.dirty.set(path, ++this.generation);
    if (ticket.full) { this.lastFullAt = this.now(); this.fullCompleted = Math.max(this.fullCompleted, ticket.fullRequested); }
    const newerActivity = this.activity !== ticket.activity;
    const deferredChanged = deferred.size !== this.deferredPaths.size || [...deferred].some(path => !this.deferredPaths.has(path));
    this.deferredPaths = deferred;
    this.pollIntervalMs = result.uploaded || result.downloaded || result.deleted || newerActivity || deferredChanged ? BASE_POLL : Math.min(MAX_POLL, this.pollIntervalMs * 2);
    this.running = false;
    this.armPoll();
    if (this.fullRequested > this.fullCompleted) this.schedule(1000);
    else if (this.eventDirty.size) this.schedule(newerActivity ? Math.max(0, (this.dirtyDeadline ?? this.now() + this.debounceMs) - this.now()) : this.debounceMs);
  }
  fail() {
    this.running = false; this.fullRequested++; this.pollIntervalMs = BASE_POLL; this.retryAt = this.now() + BASE_POLL;
    this.pause(); this.armPoll();
  }
}
module.exports = { SyncScheduler };

},
"sharded":function(module,exports,require){
'use strict';
const { DavRemote, checkedRevision, PROPFIND_MINIMAL, PROPFIND_OBJECTS, PROPFIND_BUCKETS } = require('./dav');
const { bytes, text } = require('./bytes');
const { indexRevisions } = require('./protocol');
const { AccelStore } = require('./accel');
const V2_NAMESPACE = 'obsidian-webdav-versions-v2';
const FORMAT = { version: 2, layout: 'sha256-prefix-1' };
const FORMAT_TEXT = JSON.stringify(FORMAT);
const MARKER = 'storage-v2.json';
const REV_LIMIT = 1024 * 1024;
const HASH_NAME = /^([a-f0-9]{64})\.(json|blob)$/;
const HEX = /^[a-f0-9]$/;

async function parallel(items, action, count = 4) {
  let next = 0, error;
  await Promise.all(Array.from({length:Math.min(count,items.length)},async()=>{
    while (!error && next < items.length) {
      const item=items[next++];
      try { await action(item); } catch(e) { error ||= e; }
    }
  }));
  if (error) throw error;
}
function validFormat(data) {
  try { const f=JSON.parse(text(data)); return f.version===2 && f.layout==='sha256-prefix-1' && Object.keys(f).length===2; }
  catch { return false; }
}
async function mkdir(remote, url) {
  if (await remote.propfind(url,0,true,PROPFIND_MINIMAL)!==null) return;
  const r=await remote.call('MKCOL',url,{},undefined,REV_LIMIT);
  if (![200,201,204,405].includes(r.status)) throw new Error('无法创建分目录存储：HTTP '+r.status);
  await remote.propfind(url,0,false,PROPFIND_MINIMAL);
}

class ShardedStore extends DavRemote {
  constructor(options, legacy) {
    super(options); this.folder=new URL(V2_NAMESPACE+'/',this.base); this.legacy=legacy;
    this.buckets=new Set(); this.bucketPromises=new Map();
    this.bucketCache=new Map(); this.bucketMetadataReliable='unknown';
    this.dirtyBuckets=new Set(); this.legacyEmptyVerified=false;
  }
  objectURL(id,suffix) {
    if (!/^[a-f0-9]{64}$/.test(id) || !['.json','.blob'].includes(suffix)) throw new Error('无效的对象标识。');
    return new URL(id[0]+'/'+id+suffix,this.folder);
  }
  async ensureFolder() {
    if (this.created) return;
    const format=await this.read(new URL('format.json',this.folder),REV_LIMIT,true);
    if (!format || !validFormat(format)) throw new Error('远端分目录存储尚未完成迁移。');
    this.created=true;
  }
  async immutable(url,data,type,limit,verify) {
    const name=url.pathname.slice(this.folder.pathname.length).split('/')[0];
    if (!HEX.test(name)) throw new Error('无效的分目录对象路径。');
    this.dirtyBuckets.add(name);
    if (!this.buckets.has(name)) {
      let creating=this.bucketPromises.get(name);
      if (!creating) {
        creating=mkdir(this,new URL(name+'/',this.folder)).then(()=>this.buckets.add(name));
        this.bucketPromises.set(name,creating);
      }
      try { await creating; }
      finally { if(this.bucketPromises.get(name)===creating)this.bucketPromises.delete(name); }
    }
    return super.immutable(url,data,type,limit,verify);
  }
  async _listBucketEntries(bucket, token) {
    const listed=await this.propfind(new URL(bucket+'/',this.folder),1,false,PROPFIND_OBJECTS);
    if(listed.size>=10000) throw new Error('分目录清单达到 10000 项；请扩展分桶后继续。');
    const bucketObjects=new Map(), bucketSizes=new Map();
    for(const [name,dir] of listed) {
      const m=HASH_NAME.exec(name);
      if(dir || !m || m[1][0]!==bucket || bucketObjects.has(name)) throw new Error('分目录对象路径无效或重复。');
      const url=new URL(bucket+'/'+name,this.folder);
      bucketObjects.set(name,url);
      const info=listed.meta?.get(name);
      if(info && !info.collection && Number.isSafeInteger(info.size) && info.size>=0) {
        bucketSizes.set(url.href,info.size);
      }
    }
    const prev=this.bucketCache.get(bucket);
    if(prev && prev.token && token) {
      const changed=prev.objects.size!==bucketObjects.size || [...bucketObjects.keys()].some(k=>!prev.objects.has(k));
      if(changed) {
        if(token!==prev.token && this.bucketMetadataReliable==='unknown') this.bucketMetadataReliable='verified';
        else if(token===prev.token) this.bucketMetadataReliable='unreliable';
      }
    }
    this.bucketCache.set(bucket,{ token, objects: bucketObjects, sizes: bucketSizes });
    this.dirtyBuckets.delete(bucket);
    this.buckets.add(bucket);
    return { bucketObjects, bucketSizes };
  }
  async inventory({ syncing = false, full = true, onProgress = null } = {}) {
    const root=await this.propfind(this.folder,1,false,PROPFIND_BUCKETS);
    // Maintenance also calls inventory while these markers are being moved.
    // Apply the sync gate here only for ordinary polling, using this same listing.
    if (syncing && root.has('rollback.json')) throw new Error('远端正在回退存储布局；已暂停。');
    if (syncing && !root.has('format.json')) throw new Error('远端分目录存储尚未完成迁移。');
    const buckets=[];
    for(const [name,dir] of root) {
      if(dir && HEX.test(name)) buckets.push(name);
      else if(!dir && ['format.json','migration.json','rollback.json'].includes(name)) continue;
      else throw new Error('分目录存储存在未知条目；已暂停。');
    }
    const bucketSet=new Set(buckets);
    for (const cached of this.bucketCache.keys()) {
      if (!bucketSet.has(cached)) this.bucketCache.delete(cached);
    }
    const objects=new Map(), sizes=new Map(), toList=[];
    const now=Date.now();
    for (const bucket of buckets) {
      const info=root.meta?.get(bucket);
      const etag=info?.etag || '', lastModified=info?.lastModified || '';
      const token=(etag || lastModified) ? etag+'|'+lastModified : null;
      const cached=this.bucketCache.get(bucket);
      const modifiedMs=lastModified ? Date.parse(lastModified) : NaN;
      const tokenFreshEnough=etag !== '' || (Number.isFinite(modifiedMs) && now - modifiedMs >= 5000);
      if (syncing && !full && this.bucketMetadataReliable !== 'unreliable' && !this.dirtyBuckets.has(bucket) &&
          cached && token && cached.token === token && tokenFreshEnough) {
        for (const [name, url] of cached.objects) {
          if (objects.has(name)) throw new Error('分目录对象路径无效或重复。');
          objects.set(name, url);
        }
        for (const [href, size] of cached.sizes) sizes.set(href, size);
        this.buckets.add(bucket);
      } else {
        toList.push({ bucket, token });
      }
    }
    let listedBuckets=0;
    if (toList.length > 1) onProgress?.({ phase: 'list-buckets', done: 0, total: toList.length });
    await parallel(toList,async ({ bucket, token })=>{
      const { bucketObjects, bucketSizes } = await this._listBucketEntries(bucket, token);
      for(const [name,url] of bucketObjects) {
        if(objects.has(name)) throw new Error('分目录对象路径无效或重复。');
        objects.set(name,url);
      }
      for(const [href,size] of bucketSizes) sizes.set(href,size);
      listedBuckets++;
      if (toList.length > 1) onProgress?.({ phase: 'list-buckets', done: listedBuckets, total: toList.length });
    });
    this.rememberObjects([...objects.values()].map(url => url.href), sizes);
    return objects;
  }
  async listRevisions({ full = true, onProgress = null } = {}) {
    this.clearBlobPreflights();
    await this._ensureRevisionCache();
    const objects=await this.inventory({ syncing: true, full, onProgress });
    if (full || !this.legacyEmptyVerified) {
      const leftovers=await this.legacy.propfind(this.legacy.folder,1,true,PROPFIND_MINIMAL);
      if(leftovers && [...leftovers].some(([name,dir])=>name!==MARKER || dir)) {
        throw new Error('旧目录仍有同步对象；请暂停旧客户端并完成迁移，避免遗漏旧端写入。');
      }
      this.legacyEmptyVerified=true;
    }
    const ids=[...objects.keys()].filter(n=>n.endsWith('.json')).map(n=>n.slice(0,-5));
    for(const id of this.revisions.keys()) if(!objects.has(id+'.json')) throw new Error('远端缺少以前确认的版本；已停止同步。');
    await this._resolveMissingRevisions(ids,async id=>checkedRevision(await this.read(objects.get(id+'.json'),REV_LIMIT),id), onProgress, 'v2');
    const result=ids.map(id=>this.revisions.get(id));
    for(const rev of result) if(rev.blob!==null&&!objects.has(rev.blob+'.blob')) throw new Error('远端版本引用的附件缺失；已停止同步。');
    return result;
  }
}

class AdaptiveDavRemote {
  constructor(options) {
    this.options=options;this.legacy=new DavRemote(options);this.sharded=new ShardedStore(options,this.legacy);
    this.sharded.cachedRevisions=this.legacy.cachedRevisions;
    this.selected=null;
    this.truthSynced=false;
    this.accel=options.accel ? new AccelStore(this) : null;
    if (this.accel) {
      this.legacy.accel = this.accel;
      this.sharded.accel = this.accel;
    }
  }
  attachRevisionCache(store) {
    this.legacy.attachRevisionCache(store);
    this.sharded.attachRevisionCache(store);
  }
  async flushRevisionCache() {
    if (this.legacy.revisionCacheDirty) await this.legacy.flushRevisionCache();
    if (this.sharded.revisionCacheDirty) await this.sharded.flushRevisionCache();
  }
  attachAccelState(store) {
    this.accel?.attachState(store);
  }
  async flushAccelState() {
    await this.accel?.flushState();
  }
  async publishFeed(revisions, blobSizes) {
    if (!this.accel || !revisions?.length) return;
    const layout = this.selected === this.sharded ? 'v2' : 'v1';
    await this.accel.publishFeed(revisions, blobSizes, layout);
  }
  async maybePublishSnapshot(revisions) {
    if (!this.accel || !this.selected) return;
    const layout = this.selected === this.sharded ? 'v2' : 'v1';
    await this.accel.maybePublishSnapshot(revisions, layout);
  }
  setStats(stats) {
    for (const remote of [this.legacy, this.sharded]) {
      remote.stats = stats;
      remote.request.stats = stats;
    }
  }
  async select() {
    if (this.selected) return this.selected;
    const r=this.legacy, folder=this.sharded.folder;
    if(await r.read(new URL('rollback.json',folder),REV_LIMIT,true)!==null) throw new Error('远端正在回退存储布局；已暂停。');
    const format=await r.read(new URL('format.json',folder),REV_LIMIT,true);
    if(format!==null) {
      if(!validFormat(format)) throw new Error('不支持的远端存储格式。');
      this.sharded.created=true;
      this.selected=this.sharded;return this.selected;
    }
    if(await r.propfind(folder,0,true,PROPFIND_MINIMAL)!==null) throw new Error('远端分目录存储迁移未完成；请完成迁移或回退。');
    this.selected=this.legacy;return this.selected;
  }
  probe() {return this.legacy.probe();}
  async _listRevisionsFast({ onProgress = null } = {}) {
    if (!this.accel || !this.selected || !this.truthSynced) return null;
    onProgress?.({ phase: 'list-accel' });
    const layout = this.selected === this.sharded ? 'v2' : 'v1';
    let rootListing = null;
    let feedResult = null;
    if (layout === 'v2') {
      const [root, feeds] = await Promise.all([
        this.sharded.propfind(this.sharded.folder, 1, false, PROPFIND_BUCKETS),
        this.accel.fetchNewFeeds('v2'),
      ]);
      if (root.has('rollback.json')) throw new Error('远端正在回退存储布局；已暂停。');
      if (!root.has('format.json')) throw new Error('远端分目录存储尚未完成迁移。');
      rootListing = root;
      feedResult = feeds;
    } else {
      const [migrationCheck, feeds] = await Promise.all([
        this.legacy.propfind(this.sharded.folder, 0, true, PROPFIND_MINIMAL),
        this.accel.fetchNewFeeds('v1'),
      ]);
      if (migrationCheck !== null) {
        this.selected = null;
        this.truthSynced = false;
        return null;
      }
      feedResult = feeds;
    }
    if (!feedResult) return null;
    if (layout === 'v1' && feedResult.missing) return null;
    if (layout === 'v2' && feedResult.missing && this.sharded.bucketMetadataReliable === 'unreliable') return null;

    const candidateRevs = new Map(this.selected.revisions);
    const feedBuckets = new Set();
    for (const rev of feedResult.revisions) {
      candidateRevs.set(rev.id, rev);
      feedBuckets.add(rev.id[0]);
      if (rev.blob !== null) feedBuckets.add(rev.blob[0]);
    }
    const candidateSizes = new Map(this.selected.objectSizes);
    for (const [blob, size] of feedResult.blobSizes) {
      candidateSizes.set(this.selected.objectURL(blob, '.blob').href, size);
    }

    if (layout === 'v2') {
      const buckets = [];
      for (const [name, dir] of rootListing) {
        if (dir && HEX.test(name)) buckets.push(name);
        else if (!dir && ['format.json', 'migration.json', 'rollback.json'].includes(name)) continue;
        else throw new Error('分目录存储存在未知条目；已暂停。');
      }
      const bucketSet = new Set(buckets);
      for (const cachedBucket of this.sharded.bucketCache.keys()) {
        if (!bucketSet.has(cachedBucket)) return null;
      }
      const uncoveredBuckets = [];
      const now = Date.now();
      for (const bucket of buckets) {
        const info = rootListing.meta?.get(bucket);
        const etag = info?.etag || '', lastModified = info?.lastModified || '';
        const token = (etag || lastModified) ? etag + '|' + lastModified : null;
        const cached = this.sharded.bucketCache.get(bucket);
        const modifiedMs = lastModified ? Date.parse(lastModified) : NaN;
        const tokenFreshEnough = etag !== '' || (Number.isFinite(modifiedMs) && now - modifiedMs >= 5000);
        const needsCheck = !cached || (!feedBuckets.has(bucket) && (
          !token || cached.token !== token || !tokenFreshEnough || this.sharded.dirtyBuckets.has(bucket)
        ));
        if (needsCheck) uncoveredBuckets.push({ bucket, token });
      }
      if (uncoveredBuckets.length) {
        const listedMap = new Map();
        const extraRevIds = [];
        await parallel(uncoveredBuckets, async ({ bucket, token }) => {
          const { bucketObjects, bucketSizes } = await this.sharded._listBucketEntries(bucket, token);
          listedMap.set(bucket, bucketObjects);
          for (const [href, size] of bucketSizes) candidateSizes.set(href, size);
          for (const [name] of bucketObjects) {
            if (name.endsWith('.json')) {
              const id = name.slice(0, -5);
              if (!candidateRevs.has(id)) extraRevIds.push(id);
            }
          }
        });
        for (const id of this.sharded.revisions.keys()) {
          const bucket = id[0];
          if (listedMap.has(bucket) && !listedMap.get(bucket).has(id + '.json')) {
            throw new Error('远端缺少以前确认的版本；已停止同步。');
          }
        }
        await parallel(extraRevIds, async id => {
          const rev = checkedRevision(await this.sharded.read(this.sharded.objectURL(id, '.json'), REV_LIMIT), id);
          candidateRevs.set(id, rev);
        });
        for (const rev of candidateRevs.values()) {
          if (rev.blob !== null && listedMap.has(rev.blob[0]) && !listedMap.get(rev.blob[0]).has(rev.blob + '.blob')) {
            throw new Error('远端版本引用的附件缺失；已停止同步。');
          }
        }
      }
    }

    try {
      indexRevisions(candidateRevs.values());
    } catch {
      return null;
    }

    for (const [id, rev] of candidateRevs) {
      if (!this.selected.revisions.has(id)) {
        this.selected.revisions.set(id, rev);
        if (this.selected.revisionCacheStore) {
          this.selected.cachedRevisions.set(id, rev);
          this.selected.revisionCacheDirty = true;
          this.selected.revisionCacheVersion++;
        }
      }
    }
    this.selected.objectSizes = candidateSizes;
    this.selected.objectInventory = null;
    this.selected.confirmedPuts.clear();
    this.accel.markFeedsSeen(feedResult.newFeedHashes);
    if (this.selected.stats) this.selected.stats.fastRemote = 1;
    return [...this.selected.revisions.values()];
  }
  async listRevisions(options = {}) {
    this.clearBlobPreflights();
    try {
      if (options.allowFastRemote && this.accel && this.selected && this.truthSynced) {
        const fast = await this._listRevisionsFast({ onProgress: options.onProgress });
        if (fast !== null) return fast;
      }
      // A v1 selection must still notice another device beginning migration.
      // A missing v2 collection implies both metadata GETs would be 404.
      if (this.selected === this.legacy && await this.legacy.propfind(this.sharded.folder,0,true,PROPFIND_MINIMAL) !== null) {
        this.selected = null;
      }
      const revisions = await (await this.select()).listRevisions(options);
      this.truthSynced = true;
      return revisions;
    } catch (error) {
      this.selected = null;
      this.truthSynced = false;
      this.sharded.created = false;
      this.sharded.bucketCache.clear();
      this.sharded.dirtyBuckets.clear();
      this.sharded.legacyEmptyVerified = false;
      throw error;
    }
  }
  clearBlobPreflights() { this.legacy.clearBlobPreflights(); this.sharded.clearBlobPreflights(); }
  async getBlobSize(id) {return (this.selected||await this.select()).getBlobSize(id);}
  async getBlob(id,expectedSize) {return (this.selected||await this.select()).getBlob(id,expectedSize);}
  async putBlob(id,data) {return (this.selected||await this.select()).putBlob(id,data);}
  async putRevision(rev) {return (this.selected||await this.select()).putRevision(rev);}
}

module.exports={AdaptiveDavRemote,ShardedStore,V2_NAMESPACE,FORMAT,FORMAT_TEXT,MARKER,HASH_NAME,REV_LIMIT,parallel,validFormat,mkdir};

},
"vendor/sax":function(module,exports,require){
;(function (sax) {
  // wrapper for non-node envs
  sax.parser = function (strict, opt) {
    return new SAXParser(strict, opt)
  }
  sax.SAXParser = SAXParser
  sax.SAXStream = SAXStream
  sax.createStream = createStream

  // When we pass the MAX_BUFFER_LENGTH position, start checking for buffer overruns.
  // When we check, schedule the next check for MAX_BUFFER_LENGTH - (max(buffer lengths)),
  // since that's the earliest that a buffer overrun could occur.  This way, checks are
  // as rare as required, but as often as necessary to ensure never crossing this bound.
  // Furthermore, buffers are only tested at most once per write(), so passing a very
  // large string into write() might have undesirable effects, but this is manageable by
  // the caller, so it is assumed to be safe.  Thus, a call to write() may, in the extreme
  // edge case, result in creating at most one complete copy of the string passed in.
  // Set to Infinity to have unlimited buffers.
  sax.MAX_BUFFER_LENGTH = 64 * 1024

  var buffers = [
    'comment',
    'sgmlDecl',
    'textNode',
    'tagName',
    'doctype',
    'procInstName',
    'procInstBody',
    'entity',
    'attribName',
    'attribValue',
    'cdata',
    'script',
  ]

  sax.EVENTS = [
    'text',
    'processinginstruction',
    'sgmldeclaration',
    'doctype',
    'comment',
    'opentagstart',
    'attribute',
    'opentag',
    'closetag',
    'opencdata',
    'cdata',
    'closecdata',
    'error',
    'end',
    'ready',
    'script',
    'opennamespace',
    'closenamespace',
  ]

  function SAXParser(strict, opt) {
    if (!(this instanceof SAXParser)) {
      return new SAXParser(strict, opt)
    }

    var parser = this
    clearBuffers(parser)
    parser.q = parser.c = ''
    parser.bufferCheckPosition = sax.MAX_BUFFER_LENGTH
    parser.encoding = null;
    parser.opt = opt || {}
    parser.opt.lowercase = parser.opt.lowercase || parser.opt.lowercasetags
    parser.looseCase = parser.opt.lowercase ? 'toLowerCase' : 'toUpperCase'
    parser.opt.maxEntityCount = parser.opt.maxEntityCount || 512
    parser.opt.maxEntityDepth = parser.opt.maxEntityDepth || 4
    parser.entityCount = parser.entityDepth = 0
    parser.tags = []
    parser.closed = parser.closedRoot = parser.sawRoot = false
    parser.tag = parser.error = null
    parser.strict = !!strict
    parser.noscript = !!(strict || parser.opt.noscript)
    parser.state = S.BEGIN
    parser.strictEntities = parser.opt.strictEntities
    parser.ENTITIES =
      parser.strictEntities ?
        Object.create(sax.XML_ENTITIES)
      : Object.create(sax.ENTITIES)
    parser.attribList = []

    // namespaces form a prototype chain.
    // it always points at the current tag,
    // which protos to its parent tag.
    if (parser.opt.xmlns) {
      parser.ns = Object.create(rootNS)
    }

    // disallow unquoted attribute values if not otherwise configured
    // and strict mode is true
    if (parser.opt.unquotedAttributeValues === undefined) {
      parser.opt.unquotedAttributeValues = !strict
    }

    // mostly just for error reporting
    parser.trackPosition = parser.opt.position !== false
    if (parser.trackPosition) {
      parser.position = parser.line = parser.column = 0
    }
    emit(parser, 'onready')
  }

  if (!Object.create) {
    Object.create = function (o) {
      function F() {}
      F.prototype = o
      var newf = new F()
      return newf
    }
  }

  if (!Object.keys) {
    Object.keys = function (o) {
      var a = []
      for (var i in o) if (o.hasOwnProperty(i)) a.push(i)
      return a
    }
  }

  function checkBufferLength(parser) {
    var maxAllowed = Math.max(sax.MAX_BUFFER_LENGTH, 10)
    var maxActual = 0
    for (var i = 0, l = buffers.length; i < l; i++) {
      var len = parser[buffers[i]].length
      if (len > maxAllowed) {
        // Text/cdata nodes can get big, and since they're buffered,
        // we can get here under normal conditions.
        // Avoid issues by emitting the text node now,
        // so at least it won't get any bigger.
        switch (buffers[i]) {
          case 'textNode':
            closeText(parser)
            break

          case 'cdata':
            emitNode(parser, 'oncdata', parser.cdata)
            parser.cdata = ''
            break

          case 'script':
            emitNode(parser, 'onscript', parser.script)
            parser.script = ''
            break

          default:
            error(parser, 'Max buffer length exceeded: ' + buffers[i])
        }
      }
      maxActual = Math.max(maxActual, len)
    }
    // schedule the next check for the earliest possible buffer overrun.
    var m = sax.MAX_BUFFER_LENGTH - maxActual
    parser.bufferCheckPosition = m + parser.position
  }

  function clearBuffers(parser) {
    for (var i = 0, l = buffers.length; i < l; i++) {
      parser[buffers[i]] = ''
    }
  }

  function flushBuffers(parser) {
    closeText(parser)
    if (parser.cdata !== '') {
      emitNode(parser, 'oncdata', parser.cdata)
      parser.cdata = ''
    }
    if (parser.script !== '') {
      emitNode(parser, 'onscript', parser.script)
      parser.script = ''
    }
  }

  SAXParser.prototype = {
    end: function () {
      end(this)
    },
    write: write,
    resume: function () {
      this.error = null
      return this
    },
    close: function () {
      return this.write(null)
    },
    flush: function () {
      flushBuffers(this)
    },
  }

  var Stream
  try {
    Stream = require('stream').Stream
  } catch (ex) {
    Stream = function () {}
  }
  if (!Stream) Stream = function () {}

  var streamWraps = sax.EVENTS.filter(function (ev) {
    return ev !== 'error' && ev !== 'end'
  })

  function createStream(strict, opt) {
    return new SAXStream(strict, opt)
  }

  function determineBufferEncoding(data, isEnd) {
    // BOM-based detection is the most reliable signal when present.
    if (data.length >= 2) {
      if (data[0] === 0xff && data[1] === 0xfe) {
        return 'utf-16le'
      }

      if (data[0] === 0xfe && data[1] === 0xff) {
        return 'utf-16be'
      }
    }

    if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
      return 'utf8'
    }

    if (data.length >= 4) {
      // XML documents without a BOM still start with "<?xml", which is enough
      // to distinguish UTF-16LE/BE from UTF-8 by looking at the zero bytes.
      if (data[0] === 0x3c && data[1] === 0x00 && data[2] === 0x3f && data[3] === 0x00) {
        return 'utf-16le'
      }

      if (data[0] === 0x00 && data[1] === 0x3c && data[2] === 0x00 && data[3] === 0x3f) {
        return 'utf-16be'
      }

      return 'utf8'
    }

    return isEnd ? 'utf8' : null
  }

  function SAXStream(strict, opt) {
    if (!(this instanceof SAXStream)) {
      return new SAXStream(strict, opt)
    }

    Stream.apply(this)

    this._parser = new SAXParser(strict, opt)
    this.writable = true
    this.readable = true

    var me = this

    this._parser.onend = function () {
      me.emit('end')
    }

    this._parser.onerror = function (er) {
      me.emit('error', er)

      // if didn't throw, then means error was handled.
      // go ahead and clear error, so we can write again.
      me._parser.error = null
    }

    this._decoder = null
    this._decoderBuffer = null
    streamWraps.forEach(function (ev) {
      Object.defineProperty(me, 'on' + ev, {
        get: function () {
          return me._parser['on' + ev]
        },
        set: function (h) {
          if (!h) {
            me.removeAllListeners(ev)
            me._parser['on' + ev] = h
            return h
          }
          me.on(ev, h)
        },
        enumerable: true,
        configurable: false,
      })
    })
  }

  SAXStream.prototype = Object.create(Stream.prototype, {
    constructor: {
      value: SAXStream,
    },
  })

  SAXStream.prototype._decodeBuffer = function (data, isEnd) {
    if (this._decoderBuffer) {
      // Keep incomplete leading bytes until we have enough data to infer the
      // stream encoding, then decode the buffered prefix together with the next chunk.
      data = Buffer.concat([this._decoderBuffer, data])
      this._decoderBuffer = null
    }

    if (!this._decoder) {
      var encoding = determineBufferEncoding(data, isEnd)
      if (!encoding) {
        // A very short first chunk may not contain enough bytes to detect the
        // encoding yet, so defer decoding until the next write/end call.
        this._decoderBuffer = data
        return ''
      }

      // Store the detected transport encoding so strict mode can compare it
      // with the optional encoding declared in the XML prolog later on.
      this._parser.encoding = encoding
      this._decoder = new TextDecoder(encoding)
    }

    return this._decoder.decode(data, { stream: !isEnd })
  }

  SAXStream.prototype.write = function (data) {
    if (
      typeof Buffer === 'function' &&
      typeof Buffer.isBuffer === 'function' &&
      Buffer.isBuffer(data)
    ) {
      data = this._decodeBuffer(data, false)
    } else if (this._decoderBuffer) {
      // Flush any buffered binary prefix before handling a string chunk.
      // This only matters if the caller mixes Buffer and string writes (used in test).
      var remaining = this._decodeBuffer(Buffer.alloc(0), true)
      if (remaining) {
        this._parser.write(remaining)
        this.emit('data', remaining)
      }
    }

    this._parser.write(data.toString())
    this.emit('data', data)
    return true
  }

  SAXStream.prototype.end = function (chunk) {
    if (chunk && chunk.length) {
      this.write(chunk)
    }
    // Flush any remaining decoded data from the TextDecoder
    if (this._decoderBuffer) {
      var finalChunk = this._decodeBuffer(Buffer.alloc(0), true)
      if (finalChunk) {
        this._parser.write(finalChunk)
        this.emit('data', finalChunk)
      }
    } else if (this._decoder) {
      var remaining = this._decoder.decode()
      if (remaining) {
        this._parser.write(remaining)
        this.emit('data', remaining)
      }
    }
    this._parser.end()
    return true
  }

  SAXStream.prototype.on = function (ev, handler) {
    var me = this
    if (!me._parser['on' + ev] && streamWraps.indexOf(ev) !== -1) {
      me._parser['on' + ev] = function () {
        var args =
          arguments.length === 1 ?
            [arguments[0]]
          : Array.apply(null, arguments)
        args.splice(0, 0, ev)
        me.emit.apply(me, args)
      }
    }

    return Stream.prototype.on.call(me, ev, handler)
  }

  // this really needs to be replaced with character classes.
  // XML allows all manner of ridiculous numbers and digits.
  var CDATAre = /^\[CDATA\[$/i
  var DOCTYPEre = /^DOCTYPE$/i
  var XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace'
  var XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/'
  var rootNS = { xml: XML_NAMESPACE, xmlns: XMLNS_NAMESPACE }

  // http://www.w3.org/TR/REC-xml/#NT-NameStartChar
  // This implementation works on strings, a single character at a time
  // as such, it cannot ever support astral-plane characters (10000-EFFFF)
  // without a significant breaking change to either this  parser, or the
  // JavaScript language.  Implementation of an emoji-capable xml parser
  // is left as an exercise for the reader.
  var nameStart =
    /[:_A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]/

  var nameBody =
    /[:_A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u00B7\u0300-\u036F\u203F-\u2040.\d-]/

  var entityStart =
    /[#:_A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]/
  var entityBody =
    /[#:_A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u00B7\u0300-\u036F\u203F-\u2040.\d-]/

  function isWhitespace(c) {
    return c === ' ' || c === '\n' || c === '\r' || c === '\t'
  }

  function isQuote(c) {
    return c === '"' || c === "'"
  }

  function isAttribEnd(c) {
    return c === '>' || isWhitespace(c)
  }

  function isMatch(regex, c) {
    return regex.test(c)
  }

  function notMatch(regex, c) {
    return !isMatch(regex, c)
  }

  var S = 0
  sax.STATE = {
    BEGIN: S++, // leading byte order mark or whitespace
    BEGIN_WHITESPACE: S++, // leading whitespace
    TEXT: S++, // general stuff
    TEXT_ENTITY: S++, // &amp and such.
    OPEN_WAKA: S++, // <
    SGML_DECL: S++, // <!BLARG
    SGML_DECL_QUOTED: S++, // <!BLARG foo "bar
    DOCTYPE: S++, // <!DOCTYPE
    DOCTYPE_QUOTED: S++, // <!DOCTYPE "//blah
    DOCTYPE_DTD: S++, // <!DOCTYPE "//blah" [ ...
    DOCTYPE_DTD_QUOTED: S++, // <!DOCTYPE "//blah" [ "foo
    COMMENT_STARTING: S++, // <!-
    COMMENT: S++, // <!--
    COMMENT_ENDING: S++, // <!-- blah -
    COMMENT_ENDED: S++, // <!-- blah --
    CDATA: S++, // <![CDATA[ something
    CDATA_ENDING: S++, // ]
    CDATA_ENDING_2: S++, // ]]
    PROC_INST: S++, // <?hi
    PROC_INST_BODY: S++, // <?hi there
    PROC_INST_ENDING: S++, // <?hi "there" ?
    OPEN_TAG: S++, // <strong
    OPEN_TAG_SLASH: S++, // <strong /
    ATTRIB: S++, // <a
    ATTRIB_NAME: S++, // <a foo
    ATTRIB_NAME_SAW_WHITE: S++, // <a foo _
    ATTRIB_VALUE: S++, // <a foo=
    ATTRIB_VALUE_QUOTED: S++, // <a foo="bar
    ATTRIB_VALUE_CLOSED: S++, // <a foo="bar"
    ATTRIB_VALUE_UNQUOTED: S++, // <a foo=bar
    ATTRIB_VALUE_ENTITY_Q: S++, // <foo bar="&quot;"
    ATTRIB_VALUE_ENTITY_U: S++, // <foo bar=&quot
    CLOSE_TAG: S++, // </a
    CLOSE_TAG_SAW_WHITE: S++, // </a   >
    SCRIPT: S++, // <script> ...
    SCRIPT_ENDING: S++, // <script> ... <
  }

  sax.XML_ENTITIES = Object.assign(Object.create(null), {
    amp: '&',
    gt: '>',
    lt: '<',
    quot: '"',
    apos: "'",
  })

  sax.ENTITIES = Object.assign(Object.create(null), {
    amp: '&',
    gt: '>',
    lt: '<',
    quot: '"',
    apos: "'",
    AElig: 198,
    Aacute: 193,
    Acirc: 194,
    Agrave: 192,
    Aring: 197,
    Atilde: 195,
    Auml: 196,
    Ccedil: 199,
    ETH: 208,
    Eacute: 201,
    Ecirc: 202,
    Egrave: 200,
    Euml: 203,
    Iacute: 205,
    Icirc: 206,
    Igrave: 204,
    Iuml: 207,
    Ntilde: 209,
    Oacute: 211,
    Ocirc: 212,
    Ograve: 210,
    Oslash: 216,
    Otilde: 213,
    Ouml: 214,
    THORN: 222,
    Uacute: 218,
    Ucirc: 219,
    Ugrave: 217,
    Uuml: 220,
    Yacute: 221,
    aacute: 225,
    acirc: 226,
    aelig: 230,
    agrave: 224,
    aring: 229,
    atilde: 227,
    auml: 228,
    ccedil: 231,
    eacute: 233,
    ecirc: 234,
    egrave: 232,
    eth: 240,
    euml: 235,
    iacute: 237,
    icirc: 238,
    igrave: 236,
    iuml: 239,
    ntilde: 241,
    oacute: 243,
    ocirc: 244,
    ograve: 242,
    oslash: 248,
    otilde: 245,
    ouml: 246,
    szlig: 223,
    thorn: 254,
    uacute: 250,
    ucirc: 251,
    ugrave: 249,
    uuml: 252,
    yacute: 253,
    yuml: 255,
    copy: 169,
    reg: 174,
    nbsp: 160,
    iexcl: 161,
    cent: 162,
    pound: 163,
    curren: 164,
    yen: 165,
    brvbar: 166,
    sect: 167,
    uml: 168,
    ordf: 170,
    laquo: 171,
    not: 172,
    shy: 173,
    macr: 175,
    deg: 176,
    plusmn: 177,
    sup1: 185,
    sup2: 178,
    sup3: 179,
    acute: 180,
    micro: 181,
    para: 182,
    middot: 183,
    cedil: 184,
    ordm: 186,
    raquo: 187,
    frac14: 188,
    frac12: 189,
    frac34: 190,
    iquest: 191,
    times: 215,
    divide: 247,
    OElig: 338,
    oelig: 339,
    Scaron: 352,
    scaron: 353,
    Yuml: 376,
    fnof: 402,
    circ: 710,
    tilde: 732,
    Alpha: 913,
    Beta: 914,
    Gamma: 915,
    Delta: 916,
    Epsilon: 917,
    Zeta: 918,
    Eta: 919,
    Theta: 920,
    Iota: 921,
    Kappa: 922,
    Lambda: 923,
    Mu: 924,
    Nu: 925,
    Xi: 926,
    Omicron: 927,
    Pi: 928,
    Rho: 929,
    Sigma: 931,
    Tau: 932,
    Upsilon: 933,
    Phi: 934,
    Chi: 935,
    Psi: 936,
    Omega: 937,
    alpha: 945,
    beta: 946,
    gamma: 947,
    delta: 948,
    epsilon: 949,
    zeta: 950,
    eta: 951,
    theta: 952,
    iota: 953,
    kappa: 954,
    lambda: 955,
    mu: 956,
    nu: 957,
    xi: 958,
    omicron: 959,
    pi: 960,
    rho: 961,
    sigmaf: 962,
    sigma: 963,
    tau: 964,
    upsilon: 965,
    phi: 966,
    chi: 967,
    psi: 968,
    omega: 969,
    thetasym: 977,
    upsih: 978,
    piv: 982,
    ensp: 8194,
    emsp: 8195,
    thinsp: 8201,
    zwnj: 8204,
    zwj: 8205,
    lrm: 8206,
    rlm: 8207,
    ndash: 8211,
    mdash: 8212,
    lsquo: 8216,
    rsquo: 8217,
    sbquo: 8218,
    ldquo: 8220,
    rdquo: 8221,
    bdquo: 8222,
    dagger: 8224,
    Dagger: 8225,
    bull: 8226,
    hellip: 8230,
    permil: 8240,
    prime: 8242,
    Prime: 8243,
    lsaquo: 8249,
    rsaquo: 8250,
    oline: 8254,
    frasl: 8260,
    euro: 8364,
    image: 8465,
    weierp: 8472,
    real: 8476,
    trade: 8482,
    alefsym: 8501,
    larr: 8592,
    uarr: 8593,
    rarr: 8594,
    darr: 8595,
    harr: 8596,
    crarr: 8629,
    lArr: 8656,
    uArr: 8657,
    rArr: 8658,
    dArr: 8659,
    hArr: 8660,
    forall: 8704,
    part: 8706,
    exist: 8707,
    empty: 8709,
    nabla: 8711,
    isin: 8712,
    notin: 8713,
    ni: 8715,
    prod: 8719,
    sum: 8721,
    minus: 8722,
    lowast: 8727,
    radic: 8730,
    prop: 8733,
    infin: 8734,
    ang: 8736,
    and: 8743,
    or: 8744,
    cap: 8745,
    cup: 8746,
    int: 8747,
    there4: 8756,
    sim: 8764,
    cong: 8773,
    asymp: 8776,
    ne: 8800,
    equiv: 8801,
    le: 8804,
    ge: 8805,
    sub: 8834,
    sup: 8835,
    nsub: 8836,
    sube: 8838,
    supe: 8839,
    oplus: 8853,
    otimes: 8855,
    perp: 8869,
    sdot: 8901,
    lceil: 8968,
    rceil: 8969,
    lfloor: 8970,
    rfloor: 8971,
    lang: 9001,
    rang: 9002,
    loz: 9674,
    spades: 9824,
    clubs: 9827,
    hearts: 9829,
    diams: 9830,
  })

  Object.keys(sax.ENTITIES).forEach(function (key) {
    var e = sax.ENTITIES[key]
    var s = typeof e === 'number' ? String.fromCharCode(e) : e
    sax.ENTITIES[key] = s
  })

  for (var s in sax.STATE) {
    sax.STATE[sax.STATE[s]] = s
  }

  // shorthand
  S = sax.STATE

  function emit(parser, event, data) {
    parser[event] && parser[event](data)
  }

  function getDeclaredEncoding(body) {
    var match = body && body.match(/(?:^|\s)encoding\s*=\s*(['"])([^'"]+)\1/i)
    return match ? match[2] : null
  }

  function normalizeEncodingName(encoding) {
    if (!encoding) {
      return null
    }

    return encoding.toLowerCase().replace(/[^a-z0-9]/g, '')
  }

  function encodingsMatch(detectedEncoding, declaredEncoding) {
    const detected = normalizeEncodingName(detectedEncoding)
    const declared = normalizeEncodingName(declaredEncoding)

    if (!detected || !declared) {
      return true
    }

    if (declared === 'utf16') {
      return detected === 'utf16le' || detected === 'utf16be'
    }

    return detected === declared
  }

  function validateXmlDeclarationEncoding(parser, data) {
    if (
      !parser.strict ||
      !parser.encoding ||
      !data ||
      data.name !== 'xml'
    ) {
      return
    }

    var declaredEncoding = getDeclaredEncoding(data.body)
    if (
      declaredEncoding &&
      !encodingsMatch(parser.encoding, declaredEncoding)
    ) {
      strictFail(
        parser,
        'XML declaration encoding ' +
          declaredEncoding +
          ' does not match detected stream encoding ' +
          parser.encoding.toUpperCase()
      )
    }
  }

  function emitNode(parser, nodeType, data) {
    if (parser.textNode) closeText(parser)
    emit(parser, nodeType, data)
  }

  function closeText(parser) {
    parser.textNode = textopts(parser.opt, parser.textNode)
    if (parser.textNode) emit(parser, 'ontext', parser.textNode)
    parser.textNode = ''
  }

  function textopts(opt, text) {
    if (opt.trim) text = text.trim()
    if (opt.normalize) text = text.replace(/\s+/g, ' ')
    return text
  }

  function error(parser, er) {
    closeText(parser)
    if (parser.trackPosition) {
      er +=
        '\nLine: ' +
        parser.line +
        '\nColumn: ' +
        parser.column +
        '\nChar: ' +
        parser.c
    }
    er = new Error(er)
    parser.error = er
    emit(parser, 'onerror', er)
    return parser
  }

  function end(parser) {
    if (parser.sawRoot && !parser.closedRoot)
      strictFail(parser, 'Unclosed root tag')
    if (
      parser.state !== S.BEGIN &&
      parser.state !== S.BEGIN_WHITESPACE &&
      parser.state !== S.TEXT
    ) {
      error(parser, 'Unexpected end')
    }
    closeText(parser)
    parser.c = ''
    parser.closed = true
    emit(parser, 'onend')
    SAXParser.call(parser, parser.strict, parser.opt)
    return parser
  }

  function strictFail(parser, message) {
    if (typeof parser !== 'object' || !(parser instanceof SAXParser)) {
      throw new Error('bad call to strictFail')
    }
    if (parser.strict) {
      error(parser, message)
    }
  }

  function newTag(parser) {
    if (!parser.strict) parser.tagName = parser.tagName[parser.looseCase]()
    var parent = parser.tags[parser.tags.length - 1] || parser
    var tag = (parser.tag = { name: parser.tagName, attributes: {} })

    // will be overridden if tag contails an xmlns="foo" or xmlns:foo="bar"
    if (parser.opt.xmlns) {
      tag.ns = parent.ns
    }
    parser.attribList.length = 0
    emitNode(parser, 'onopentagstart', tag)
  }

  function qname(name, attribute) {
    var i = name.indexOf(':')
    var qualName = i < 0 ? ['', name] : name.split(':')
    var prefix = qualName[0]
    var local = qualName[1]

    // <x "xmlns"="http://foo">
    if (attribute && name === 'xmlns') {
      prefix = 'xmlns'
      local = ''
    }

    return { prefix: prefix, local: local }
  }

  function attrib(parser) {
    if (!parser.strict) {
      parser.attribName = parser.attribName[parser.looseCase]()
    }

    if (
      parser.attribList.indexOf(parser.attribName) !== -1 ||
      parser.tag.attributes.hasOwnProperty(parser.attribName)
    ) {
      parser.attribName = parser.attribValue = ''
      return
    }

    if (parser.opt.xmlns) {
      var qn = qname(parser.attribName, true)
      var prefix = qn.prefix
      var local = qn.local

      if (prefix === 'xmlns') {
        // namespace binding attribute. push the binding into scope
        if (local === 'xml' && parser.attribValue !== XML_NAMESPACE) {
          strictFail(
            parser,
            'xml: prefix must be bound to ' +
              XML_NAMESPACE +
              '\n' +
              'Actual: ' +
              parser.attribValue
          )
        } else if (
          local === 'xmlns' &&
          parser.attribValue !== XMLNS_NAMESPACE
        ) {
          strictFail(
            parser,
            'xmlns: prefix must be bound to ' +
              XMLNS_NAMESPACE +
              '\n' +
              'Actual: ' +
              parser.attribValue
          )
        } else {
          var tag = parser.tag
          var parent = parser.tags[parser.tags.length - 1] || parser
          if (tag.ns === parent.ns) {
            tag.ns = Object.create(parent.ns)
          }
          tag.ns[local] = parser.attribValue
        }
      }

      // defer onattribute events until all attributes have been seen
      // so any new bindings can take effect. preserve attribute order
      // so deferred events can be emitted in document order
      parser.attribList.push([parser.attribName, parser.attribValue])
    } else {
      // in non-xmlns mode, we can emit the event right away
      parser.tag.attributes[parser.attribName] = parser.attribValue
      emitNode(parser, 'onattribute', {
        name: parser.attribName,
        value: parser.attribValue,
      })
    }

    parser.attribName = parser.attribValue = ''
  }

  function openTag(parser, selfClosing) {
    if (parser.opt.xmlns) {
      // emit namespace binding events
      var tag = parser.tag

      // add namespace info to tag
      var qn = qname(parser.tagName)
      tag.prefix = qn.prefix
      tag.local = qn.local
      tag.uri = tag.ns[qn.prefix] || ''

      if (tag.prefix && !tag.uri) {
        strictFail(
          parser,
          'Unbound namespace prefix: ' + JSON.stringify(parser.tagName)
        )
        tag.uri = qn.prefix
      }

      var parent = parser.tags[parser.tags.length - 1] || parser
      if (tag.ns && parent.ns !== tag.ns) {
        Object.keys(tag.ns).forEach(function (p) {
          emitNode(parser, 'onopennamespace', {
            prefix: p,
            uri: tag.ns[p],
          })
        })
      }

      // handle deferred onattribute events
      // Note: do not apply default ns to attributes:
      //   http://www.w3.org/TR/REC-xml-names/#defaulting
      for (var i = 0, l = parser.attribList.length; i < l; i++) {
        var nv = parser.attribList[i]
        var name = nv[0]
        var value = nv[1]
        var qualName = qname(name, true)
        var prefix = qualName.prefix
        var local = qualName.local
        var uri = prefix === '' ? '' : tag.ns[prefix] || ''
        var a = {
          name: name,
          value: value,
          prefix: prefix,
          local: local,
          uri: uri,
        }

        // if there's any attributes with an undefined namespace,
        // then fail on them now.
        if (prefix && prefix !== 'xmlns' && !uri) {
          strictFail(
            parser,
            'Unbound namespace prefix: ' + JSON.stringify(prefix)
          )
          a.uri = prefix
        }
        parser.tag.attributes[name] = a
        emitNode(parser, 'onattribute', a)
      }
      parser.attribList.length = 0
    }

    parser.tag.isSelfClosing = !!selfClosing

    // process the tag
    parser.sawRoot = true
    parser.tags.push(parser.tag)
    emitNode(parser, 'onopentag', parser.tag)
    if (!selfClosing) {
      // special case for <script> in non-strict mode.
      if (!parser.noscript && parser.tagName.toLowerCase() === 'script') {
        parser.state = S.SCRIPT
      } else {
        parser.state = S.TEXT
      }
      parser.tag = null
      parser.tagName = ''
    }
    parser.attribName = parser.attribValue = ''
    parser.attribList.length = 0
  }

  function closeTag(parser) {
    if (!parser.tagName) {
      strictFail(parser, 'Weird empty close tag.')
      parser.textNode += '</>'
      parser.state = S.TEXT
      return
    }

    if (parser.script) {
      if (parser.tagName !== 'script') {
        parser.script += '</' + parser.tagName + '>'
        parser.tagName = ''
        parser.state = S.SCRIPT
        return
      }
      emitNode(parser, 'onscript', parser.script)
      parser.script = ''
    }

    // first make sure that the closing tag actually exists.
    // <a><b></c></b></a> will close everything, otherwise.
    var t = parser.tags.length
    var tagName = parser.tagName
    if (!parser.strict) {
      tagName = tagName[parser.looseCase]()
    }
    var closeTo = tagName
    while (t--) {
      var close = parser.tags[t]
      if (close.name !== closeTo) {
        // fail the first time in strict mode
        strictFail(parser, 'Unexpected close tag')
      } else {
        break
      }
    }

    // didn't find it.  we already failed for strict, so just abort.
    if (t < 0) {
      strictFail(parser, 'Unmatched closing tag: ' + parser.tagName)
      parser.textNode += '</' + parser.tagName + '>'
      parser.state = S.TEXT
      return
    }
    parser.tagName = tagName
    var s = parser.tags.length
    while (s-- > t) {
      var tag = (parser.tag = parser.tags.pop())
      parser.tagName = parser.tag.name
      emitNode(parser, 'onclosetag', parser.tagName)

      var x = {}
      for (var i in tag.ns) {
        x[i] = tag.ns[i]
      }

      var parent = parser.tags[parser.tags.length - 1] || parser
      if (parser.opt.xmlns && tag.ns !== parent.ns) {
        // remove namespace bindings introduced by tag
        Object.keys(tag.ns).forEach(function (p) {
          var n = tag.ns[p]
          emitNode(parser, 'onclosenamespace', { prefix: p, uri: n })
        })
      }
    }
    if (t === 0) parser.closedRoot = true
    parser.tagName = parser.attribValue = parser.attribName = ''
    parser.attribList.length = 0
    parser.state = S.TEXT
  }

  function parseEntity(parser) {
    var entity = parser.entity
    var entityLC = entity.toLowerCase()
    var num
    var numStr = ''

    if (parser.ENTITIES[entity]) {
      return parser.ENTITIES[entity]
    }
    if (parser.ENTITIES[entityLC]) {
      return parser.ENTITIES[entityLC]
    }
    entity = entityLC
    if (entity.charAt(0) === '#') {
      if (entity.charAt(1) === 'x') {
        entity = entity.slice(2)
        num = parseInt(entity, 16)
        numStr = num.toString(16)
      } else {
        entity = entity.slice(1)
        num = parseInt(entity, 10)
        numStr = num.toString(10)
      }
    }
    entity = entity.replace(/^0+/, '')
    if (
      isNaN(num) ||
      numStr.toLowerCase() !== entity ||
      num < 0 ||
      num > 0x10ffff ||
      !isXmlChar(num)
    ) {
      strictFail(parser, 'Invalid character entity')
      return '&' + parser.entity + ';'
    }

    return String.fromCodePoint(num)
  }

  // Returns true if `num` is a code point that matches the XML `Char`
  // production, false otherwise. Character references that resolve to a
  // character outside this range (e.g. surrogates or restricted control
  // characters) are not well-formed.
  // https://www.w3.org/TR/REC-xml/#NT-Char
  // https://www.w3.org/TR/REC-xml/#wf-Legalchar
  function isXmlChar(num) {
    return (
      num === 0x9 ||
      num === 0xa ||
      num === 0xd ||
      (num >= 0x20 && num <= 0xd7ff) ||
      (num >= 0xe000 && num <= 0xfffd) ||
      (num >= 0x10000 && num <= 0x10ffff)
    )
  }

  function beginWhiteSpace(parser, c) {
    if (c === '<') {
      parser.state = S.OPEN_WAKA
      parser.startTagPosition = parser.position
    } else if (!isWhitespace(c)) {
      // have to process this as a text node.
      // weird, but happens.
      strictFail(parser, 'Non-whitespace before first tag.')
      parser.textNode = c
      parser.state = S.TEXT
    }
  }

  function charAt(chunk, i) {
    var result = ''
    if (i < chunk.length) {
      result = chunk.charAt(i)
    }
    return result
  }

  function write(chunk) {
    var parser = this
    if (this.error) {
      throw this.error
    }
    if (parser.closed) {
      return error(
        parser,
        'Cannot write after close. Assign an onready handler.'
      )
    }
    if (chunk === null) {
      return end(parser)
    }
    if (typeof chunk === 'object') {
      chunk = chunk.toString()
    }
    var i = 0
    var c = ''
    while (true) {
      c = charAt(chunk, i++)
      parser.c = c

      if (!c) {
        break
      }

      if (parser.trackPosition) {
        parser.position++
        if (c === '\n') {
          parser.line++
          parser.column = 0
        } else {
          parser.column++
        }
      }

      switch (parser.state) {
        case S.BEGIN:
          parser.state = S.BEGIN_WHITESPACE
          if (c === '\uFEFF') {
            continue
          }
          beginWhiteSpace(parser, c)
          continue

        case S.BEGIN_WHITESPACE:
          beginWhiteSpace(parser, c)
          continue

        case S.TEXT:
          if (parser.sawRoot && !parser.closedRoot) {
            var starti = i - 1
            while (c && c !== '<' && c !== '&') {
              c = charAt(chunk, i++)
              if (c && parser.trackPosition) {
                parser.position++
                if (c === '\n') {
                  parser.line++
                  parser.column = 0
                } else {
                  parser.column++
                }
              }
            }
            parser.textNode += chunk.substring(starti, i - 1)
          }
          if (
            c === '<' &&
            !(parser.sawRoot && parser.closedRoot && !parser.strict)
          ) {
            parser.state = S.OPEN_WAKA
            parser.startTagPosition = parser.position
          } else {
            if (
              !isWhitespace(c) &&
              (!parser.sawRoot || parser.closedRoot)
            ) {
              strictFail(parser, 'Text data outside of root node.')
            }
            if (c === '&') {
              parser.state = S.TEXT_ENTITY
            } else {
              parser.textNode += c
            }
          }
          continue

        case S.SCRIPT:
          // only non-strict
          if (c === '<') {
            parser.state = S.SCRIPT_ENDING
          } else {
            parser.script += c
          }
          continue

        case S.SCRIPT_ENDING:
          if (c === '/') {
            parser.state = S.CLOSE_TAG
          } else {
            parser.script += '<' + c
            parser.state = S.SCRIPT
          }
          continue

        case S.OPEN_WAKA:
          // either a /, ?, !, or text is coming next.
          if (c === '!') {
            parser.state = S.SGML_DECL
            parser.sgmlDecl = ''
          } else if (isWhitespace(c)) {
            // wait for it...
          } else if (isMatch(nameStart, c)) {
            parser.state = S.OPEN_TAG
            parser.tagName = c
          } else if (c === '/') {
            parser.state = S.CLOSE_TAG
            parser.tagName = ''
          } else if (c === '?') {
            parser.state = S.PROC_INST
            parser.procInstName = parser.procInstBody = ''
          } else {
            strictFail(parser, 'Unencoded <')
            // if there was some whitespace, then add that in.
            if (parser.startTagPosition + 1 < parser.position) {
              var pad = parser.position - parser.startTagPosition
              c = new Array(pad).join(' ') + c
            }
            parser.textNode += '<' + c
            parser.state = S.TEXT
          }
          continue

        case S.SGML_DECL:
          if (parser.sgmlDecl + c === '--') {
            parser.state = S.COMMENT
            parser.comment = ''
            parser.sgmlDecl = ''
            continue
          }

          if (
            parser.doctype &&
            parser.doctype !== true &&
            parser.sgmlDecl
          ) {
            parser.state = S.DOCTYPE_DTD
            parser.doctype += '<!' + parser.sgmlDecl + c
            parser.sgmlDecl = ''
          } else if (CDATAre.test(parser.sgmlDecl + c)) {
            emitNode(parser, 'onopencdata')
            parser.state = S.CDATA
            parser.sgmlDecl = ''
            parser.cdata = ''
          } else if (DOCTYPEre.test(parser.sgmlDecl + c)) {
            parser.state = S.DOCTYPE
            if (parser.doctype || parser.sawRoot) {
              strictFail(
                parser,
                'Inappropriately located doctype declaration'
              )
            }
            parser.doctype = ''
            parser.sgmlDecl = ''
          } else if (c === '>') {
            emitNode(parser, 'onsgmldeclaration', parser.sgmlDecl)
            parser.sgmlDecl = ''
            parser.state = S.TEXT
          } else if (isQuote(c)) {
            parser.state = S.SGML_DECL_QUOTED
            parser.sgmlDecl += c
          } else {
            parser.sgmlDecl += c
          }
          continue

        case S.SGML_DECL_QUOTED:
          if (c === parser.q) {
            parser.state = S.SGML_DECL
            parser.q = ''
          }
          parser.sgmlDecl += c
          continue

        case S.DOCTYPE:
          if (c === '>') {
            parser.state = S.TEXT
            emitNode(parser, 'ondoctype', parser.doctype)
            parser.doctype = true // just remember that we saw it.
          } else {
            parser.doctype += c
            if (c === '[') {
              parser.state = S.DOCTYPE_DTD
            } else if (isQuote(c)) {
              parser.state = S.DOCTYPE_QUOTED
              parser.q = c
            }
          }
          continue

        case S.DOCTYPE_QUOTED:
          parser.doctype += c
          if (c === parser.q) {
            parser.q = ''
            parser.state = S.DOCTYPE
          }
          continue

        case S.DOCTYPE_DTD:
          if (c === ']') {
            parser.doctype += c
            parser.state = S.DOCTYPE
          } else if (c === '<') {
            parser.state = S.OPEN_WAKA
            parser.startTagPosition = parser.position
          } else if (isQuote(c)) {
            parser.doctype += c
            parser.state = S.DOCTYPE_DTD_QUOTED
            parser.q = c
          } else {
            parser.doctype += c
          }
          continue

        case S.DOCTYPE_DTD_QUOTED:
          parser.doctype += c
          if (c === parser.q) {
            parser.state = S.DOCTYPE_DTD
            parser.q = ''
          }
          continue

        case S.COMMENT:
          if (c === '-') {
            parser.state = S.COMMENT_ENDING
          } else {
            parser.comment += c
          }
          continue

        case S.COMMENT_ENDING:
          if (c === '-') {
            parser.state = S.COMMENT_ENDED
            parser.comment = textopts(parser.opt, parser.comment)
            if (parser.comment) {
              emitNode(parser, 'oncomment', parser.comment)
            }
            parser.comment = ''
          } else {
            parser.comment += '-' + c
            parser.state = S.COMMENT
          }
          continue

        case S.COMMENT_ENDED:
          if (c !== '>') {
            strictFail(parser, 'Malformed comment')
            // allow <!-- blah -- bloo --> in non-strict mode,
            // which is a comment of " blah -- bloo "
            parser.comment += '--' + c
            parser.state = S.COMMENT
          } else if (parser.doctype && parser.doctype !== true) {
            parser.state = S.DOCTYPE_DTD
          } else {
            parser.state = S.TEXT
          }
          continue

        case S.CDATA:
          var starti = i - 1
          while (c && c !== ']') {
            c = charAt(chunk, i++)
            if (c && parser.trackPosition) {
              parser.position++
              if (c === '\n') {
                parser.line++
                parser.column = 0
              } else {
                parser.column++
              }
            }
          }
          parser.cdata += chunk.substring(starti, i - 1)
          if (c === ']') {
            parser.state = S.CDATA_ENDING
          }
          continue

        case S.CDATA_ENDING:
          if (c === ']') {
            parser.state = S.CDATA_ENDING_2
          } else {
            parser.cdata += ']' + c
            parser.state = S.CDATA
          }
          continue

        case S.CDATA_ENDING_2:
          if (c === '>') {
            if (parser.cdata) {
              emitNode(parser, 'oncdata', parser.cdata)
            }
            emitNode(parser, 'onclosecdata')
            parser.cdata = ''
            parser.state = S.TEXT
          } else if (c === ']') {
            parser.cdata += ']'
          } else {
            parser.cdata += ']]' + c
            parser.state = S.CDATA
          }
          continue

        case S.PROC_INST:
          if (c === '?') {
            parser.state = S.PROC_INST_ENDING
          } else if (isWhitespace(c)) {
            parser.state = S.PROC_INST_BODY
          } else {
            parser.procInstName += c
          }
          continue

        case S.PROC_INST_BODY:
          if (!parser.procInstBody && isWhitespace(c)) {
            continue
          } else if (c === '?') {
            parser.state = S.PROC_INST_ENDING
          } else {
            parser.procInstBody += c
          }
          continue

        case S.PROC_INST_ENDING:
          if (c === '>') {
            const procInstEndData = {
              name: parser.procInstName,
              body: parser.procInstBody,
            }
            validateXmlDeclarationEncoding(parser, procInstEndData)
            emitNode(parser, 'onprocessinginstruction', procInstEndData)
            parser.procInstName = parser.procInstBody = ''
            parser.state = S.TEXT
          } else {
            parser.procInstBody += '?' + c
            parser.state = S.PROC_INST_BODY
          }
          continue

        case S.OPEN_TAG:
          if (isMatch(nameBody, c)) {
            parser.tagName += c
          } else {
            newTag(parser)
            if (c === '>') {
              openTag(parser)
            } else if (c === '/') {
              parser.state = S.OPEN_TAG_SLASH
            } else {
              if (!isWhitespace(c)) {
                strictFail(parser, 'Invalid character in tag name')
              }
              parser.state = S.ATTRIB
            }
          }
          continue

        case S.OPEN_TAG_SLASH:
          if (c === '>') {
            openTag(parser, true)
            closeTag(parser)
          } else {
            strictFail(
              parser,
              'Forward-slash in opening tag not followed by >'
            )
            parser.state = S.ATTRIB
          }
          continue

        case S.ATTRIB:
          // haven't read the attribute name yet.
          if (isWhitespace(c)) {
            continue
          } else if (c === '>') {
            openTag(parser)
          } else if (c === '/') {
            parser.state = S.OPEN_TAG_SLASH
          } else if (isMatch(nameStart, c)) {
            parser.attribName = c
            parser.attribValue = ''
            parser.state = S.ATTRIB_NAME
          } else {
            strictFail(parser, 'Invalid attribute name')
          }
          continue

        case S.ATTRIB_NAME:
          if (c === '=') {
            parser.state = S.ATTRIB_VALUE
          } else if (c === '>') {
            strictFail(parser, 'Attribute without value')
            parser.attribValue = parser.attribName
            attrib(parser)
            openTag(parser)
          } else if (isWhitespace(c)) {
            parser.state = S.ATTRIB_NAME_SAW_WHITE
          } else if (isMatch(nameBody, c)) {
            parser.attribName += c
          } else {
            strictFail(parser, 'Invalid attribute name')
          }
          continue

        case S.ATTRIB_NAME_SAW_WHITE:
          if (c === '=') {
            parser.state = S.ATTRIB_VALUE
          } else if (isWhitespace(c)) {
            continue
          } else {
            strictFail(parser, 'Attribute without value')
            parser.tag.attributes[parser.attribName] = ''
            parser.attribValue = ''
            emitNode(parser, 'onattribute', {
              name: parser.attribName,
              value: '',
            })
            parser.attribName = ''
            if (c === '>') {
              openTag(parser)
            } else if (isMatch(nameStart, c)) {
              parser.attribName = c
              parser.state = S.ATTRIB_NAME
            } else {
              strictFail(parser, 'Invalid attribute name')
              parser.state = S.ATTRIB
            }
          }
          continue

        case S.ATTRIB_VALUE:
          if (isWhitespace(c)) {
            continue
          } else if (isQuote(c)) {
            parser.q = c
            parser.state = S.ATTRIB_VALUE_QUOTED
          } else {
            if (!parser.opt.unquotedAttributeValues) {
              error(parser, 'Unquoted attribute value')
            }
            parser.state = S.ATTRIB_VALUE_UNQUOTED
            parser.attribValue = c
          }
          continue

        case S.ATTRIB_VALUE_QUOTED:
          if (c !== parser.q) {
            if (c === '&') {
              parser.state = S.ATTRIB_VALUE_ENTITY_Q
            } else {
              parser.attribValue += c
            }
            continue
          }
          attrib(parser)
          parser.q = ''
          parser.state = S.ATTRIB_VALUE_CLOSED
          continue

        case S.ATTRIB_VALUE_CLOSED:
          if (isWhitespace(c)) {
            parser.state = S.ATTRIB
          } else if (c === '>') {
            openTag(parser)
          } else if (c === '/') {
            parser.state = S.OPEN_TAG_SLASH
          } else if (isMatch(nameStart, c)) {
            strictFail(parser, 'No whitespace between attributes')
            parser.attribName = c
            parser.attribValue = ''
            parser.state = S.ATTRIB_NAME
          } else {
            strictFail(parser, 'Invalid attribute name')
          }
          continue

        case S.ATTRIB_VALUE_UNQUOTED:
          if (!isAttribEnd(c)) {
            if (c === '&') {
              parser.state = S.ATTRIB_VALUE_ENTITY_U
            } else {
              parser.attribValue += c
            }
            continue
          }
          attrib(parser)
          if (c === '>') {
            openTag(parser)
          } else {
            parser.state = S.ATTRIB
          }
          continue

        case S.CLOSE_TAG:
          if (!parser.tagName) {
            if (isWhitespace(c)) {
              continue
            } else if (notMatch(nameStart, c)) {
              if (parser.script) {
                parser.script += '</' + c
                parser.state = S.SCRIPT
              } else {
                strictFail(parser, 'Invalid tagname in closing tag.')
              }
            } else {
              parser.tagName = c
            }
          } else if (c === '>') {
            closeTag(parser)
          } else if (isMatch(nameBody, c)) {
            parser.tagName += c
          } else if (parser.script) {
            parser.script += '</' + parser.tagName + c
            parser.tagName = ''
            parser.state = S.SCRIPT
          } else {
            if (!isWhitespace(c)) {
              strictFail(parser, 'Invalid tagname in closing tag')
            }
            parser.state = S.CLOSE_TAG_SAW_WHITE
          }
          continue

        case S.CLOSE_TAG_SAW_WHITE:
          if (isWhitespace(c)) {
            continue
          }
          if (c === '>') {
            closeTag(parser)
          } else {
            strictFail(parser, 'Invalid characters in closing tag')
          }
          continue

        case S.TEXT_ENTITY:
        case S.ATTRIB_VALUE_ENTITY_Q:
        case S.ATTRIB_VALUE_ENTITY_U:
          var returnState
          var buffer
          switch (parser.state) {
            case S.TEXT_ENTITY:
              returnState = S.TEXT
              buffer = 'textNode'
              break

            case S.ATTRIB_VALUE_ENTITY_Q:
              returnState = S.ATTRIB_VALUE_QUOTED
              buffer = 'attribValue'
              break

            case S.ATTRIB_VALUE_ENTITY_U:
              returnState = S.ATTRIB_VALUE_UNQUOTED
              buffer = 'attribValue'
              break
          }

          if (c === ';') {
            var parsedEntity = parseEntity(parser)
            if (
              parser.opt.unparsedEntities &&
              !Object.values(sax.XML_ENTITIES).includes(parsedEntity)
            ) {
              if ((parser.entityCount += 1) > parser.opt.maxEntityCount) {
                error(
                  parser,
                  'Parsed entity count exceeds max entity count'
                )
              }

              if ((parser.entityDepth += 1) > parser.opt.maxEntityDepth) {
                error(
                  parser,
                  'Parsed entity depth exceeds max entity depth'
                )
              }

              parser.entity = ''
              parser.state = returnState
              parser.write(parsedEntity)
              parser.entityDepth -= 1
            } else {
              parser[buffer] += parsedEntity
              parser.entity = ''
              parser.state = returnState
            }
          } else if (
            isMatch(parser.entity.length ? entityBody : entityStart, c)
          ) {
            parser.entity += c
          } else {
            strictFail(parser, 'Invalid character in entity name')
            parser[buffer] += '&' + parser.entity + c
            parser.entity = ''
            parser.state = returnState
          }

          continue

        default: /* istanbul ignore next */ {
          throw new Error(parser, 'Unknown state: ' + parser.state)
        }
      }
    } // while

    if (parser.position >= parser.bufferCheckPosition) {
      checkBufferLength(parser)
    }
    return parser
  }

  /*! http://mths.be/fromcodepoint v0.1.0 by @mathias */
  /* istanbul ignore next */
  if (!String.fromCodePoint) {
    ;(function () {
      var stringFromCharCode = String.fromCharCode
      var floor = Math.floor
      var fromCodePoint = function () {
        var MAX_SIZE = 0x4000
        var codeUnits = []
        var highSurrogate
        var lowSurrogate
        var index = -1
        var length = arguments.length
        if (!length) {
          return ''
        }
        var result = ''
        while (++index < length) {
          var codePoint = Number(arguments[index])
          if (
            !isFinite(codePoint) || // `NaN`, `+Infinity`, or `-Infinity`
            codePoint < 0 || // not a valid Unicode code point
            codePoint > 0x10ffff || // not a valid Unicode code point
            floor(codePoint) !== codePoint // not an integer
          ) {
            throw RangeError('Invalid code point: ' + codePoint)
          }
          if (codePoint <= 0xffff) {
            // BMP code point
            codeUnits.push(codePoint)
          } else {
            // Astral code point; split in surrogate halves
            // http://mathiasbynens.be/notes/javascript-encoding#surrogate-formulae
            codePoint -= 0x10000
            highSurrogate = (codePoint >> 10) + 0xd800
            lowSurrogate = (codePoint % 0x400) + 0xdc00
            codeUnits.push(highSurrogate, lowSurrogate)
          }
          if (index + 1 === length || codeUnits.length > MAX_SIZE) {
            result += stringFromCharCode.apply(null, codeUnits)
            codeUnits.length = 0
          }
        }
        return result
      }
      /* istanbul ignore next */
      if (Object.defineProperty) {
        Object.defineProperty(String, 'fromCodePoint', {
          value: fromCodePoint,
          configurable: true,
          writable: true,
        })
      } else {
        String.fromCodePoint = fromCodePoint
      }
    })()
  }
})(typeof exports === 'undefined' ? (this.sax = {}) : exports)

}
};

const nativeRequire = require;
const cache = Object.create(null);
function load(id) {
  if (cache[id]) return cache[id].exports;
  if (!Object.hasOwn(factories, id)) throw new Error('Unknown local module: ' + id);
  const mod = cache[id] = { exports: {} };
  const dir = id.split('/').slice(0,-1);
  factories[id](mod, mod.exports, name => name.startsWith('./') ? load([...dir, name.slice(2)].join('/')) : nativeRequire(name));
  return mod.exports;
}
module.exports = load('plugin');
