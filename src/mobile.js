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
