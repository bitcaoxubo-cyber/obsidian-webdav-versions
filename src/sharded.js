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
