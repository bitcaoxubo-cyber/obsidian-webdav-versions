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
