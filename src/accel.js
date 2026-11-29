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
