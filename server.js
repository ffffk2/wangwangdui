/**
 * server.js — 本地影视播放服务(零依赖, BS 架构, 跨平台 win/mac/linux)
 *
 * 用法:
 *   node server.js                       # 默认 http://<LAN_IP>:8686
 *   PORT=9000 node server.js             # 自定义端口
 *   HOST=127.0.0.1 node server.js        # 仅本机访问
 *   NO_OPEN=1 node server.js             # 不自动打开浏览器
 *   CACHE_DIR=D:/video-cache node server.js  # 缓存目录(默认 <项目>/cache, 改目录启动时自动迁移旧缓存)
 *                                            # 只有手动缓存的整集会写盘, 播放过程不落文件
 *
 * 资源结构(多目录, 递归扫描):
 *   resources/<任意子目录>/<片库>.json    # crawl.js 生成; 新增文件刷新页面即生效
 *
 * 接口:
 *   GET  /api/library                    片库(递归合并 resources 下全部 .json)
 *   GET  /api/video?file=&id=            影片详情+分集+观看进度
 *   GET  /api/history                    观看历史
 *   POST /api/history                    {action:'save'|'remove'|'clear',...}
 *   GET  /api/cache                      已缓存的整集列表(一集一个 .ts/总用量/目录)
 *   GET  /api/cache/tasks                手动缓存任务列表(整集预下载进度)
 *   POST /api/cache/task                 手动缓存: {action:'start'|'startSeason'|'cancel'|'remove'|'delete'|'clearErrors',...}
 *   GET  /proxy?url=                     m3u8/ts 反向代理(解决跨域/防盗链)
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');
const { URL } = require('url');

const PORT = +process.env.PORT || 8686;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC = path.join(__dirname, 'public');
const RES_DIR = path.join(__dirname, 'resources');
const DATA_DIR = path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
// 缓存目录: 默认 <项目>/cache, CACHE_DIR 可改(相对路径按项目目录解析)
// 只有手动缓存的整集会写盘(cache/episodes/), 播放过程不落任何文件
const CACHE_DIR = path.resolve(__dirname, process.env.CACHE_DIR || 'cache');

const UA = 'okhttp/3.15';
// keep-alive 连接池: 复用 TLS 连接, 消除每片 1.5s 的握手延迟(实测降到 0.3-0.7s)
const HTTPS_AGENT = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: true, keepAliveMsecs: 30000,
  maxSockets: 16, maxFreeSockets: 8,
});
const HTTP_AGENT = new http.Agent({
  keepAlive: true, keepAliveMsecs: 30000,
  maxSockets: 16, maxFreeSockets: 8,
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

/* ---------------- 片库: 递归扫描 resources 下的 .json ---------------- */
function walkJsonFiles(dir, base) {
  let out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out = out.concat(walkJsonFiles(full, base));
    } else if (e.isFile() && e.name.toLowerCase().endsWith('.json')) {
      // file 标识统一为 posix 风格相对路径, 跨平台一致
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

function loadLibraries() {
  const libs = [];
  for (const relFile of walkJsonFiles(RES_DIR, RES_DIR)) {
    try {
      const conf = JSON.parse(fs.readFileSync(path.join(RES_DIR, ...relFile.split('/')), 'utf8'));
      const videos = (conf.videos || []).map(v => ({ ...v, lib: relFile }));
      libs.push({
        file: relFile,
        dir: path.posix.dirname(relFile) === '.' ? '' : path.posix.dirname(relFile),
        source: conf.source || {},
        videos,
      });
    } catch (e) {
      console.error(`配置文件解析失败 ${relFile}: ${e.message}`);
    }
  }
  return libs;
}

/* ---------------- 历史/进度 ---------------- */
function loadHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); }
  catch { return { items: {} }; }
}
function saveHistory(h) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(h, null, 1), 'utf8');
}

/* ---------------- 本地配置(记录上次缓存目录, 供改目录时自动迁移) ---------------- */
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}
function saveConfig(conf) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(conf, null, 1), 'utf8');
}

/* ---------------- 上游请求 ---------------- */
function upstream(target, extraHeaders, cb) {
  const u = new URL(target);
  const mod = u.protocol === 'http:' ? http : https;
  const headers = { 'User-Agent': UA, ...(extraHeaders || {}) };
  const req = mod.get(target, {
    headers,
    agent: u.protocol === 'https:' ? HTTPS_AGENT : HTTP_AGENT,
    timeout: 25000,
  }, cb);
  req.on('timeout', () => req.destroy(new Error('upstream timeout')));
  return req;
}

/* ---------------- 分片预取缓存 ----------------
 * 该 CDN 每片约 1s 视频但冷连接要 1.5s+, 播放器串行拉片必然卡顿。
 * 策略: 播放器每请求一片, 后台预抓其后 3 片入内存 LRU,
 *       下一次请求直接命中缓存(≈0ms), 预取链持续跑在播放前面。 */
const SEG_CACHE_MAX = 60;      // 最多缓存分片数(约 18MB)
const PREFETCH_AHEAD = 3;
const segCache = new Map();    // url -> Buffer
const segMeta = new Map();     // url -> content-type
const segInflight = new Map(); // url -> Promise<Buffer>
const segOrder = new Map();    // playlistUrl -> [segmentUrl, ...]
const segIndex = new Map();    // segmentUrl -> { pl, i }

function cachePut(url, buf, ct) {
  if (segCache.has(url)) segCache.delete(url);
  segCache.set(url, buf);
  segMeta.set(url, ct || 'video/mp2t');
  while (segCache.size > SEG_CACHE_MAX) {
    const k = segCache.keys().next().value;
    segCache.delete(k);
    segMeta.delete(k);
  }
}

function loadSegment(url) { // 内存未命中 → 整集单文件 → 回源(不落盘)
  return readEpisodeSegment(url).then(fromEpi => {
    if (fromEpi) { cachePut(url, fromEpi, 'video/mp2t'); return fromEpi; }
    return new Promise((resolve, reject) => {
      upstream(url, null, up => {
        const chunks = [];
        up.on('data', c => chunks.push(c));
        up.on('end', () => {
          const b = Buffer.concat(chunks);
          cachePut(url, b, up.headers['content-type']);
          resolve(b);
        });
        up.on('error', reject);
      }).on('error', reject);
    });
  });
}

function fetchSegment(url) {
  if (segCache.has(url)) return Promise.resolve(segCache.get(url));
  if (segInflight.has(url)) return segInflight.get(url);
  const p = loadSegment(url).then(
    buf => { segInflight.delete(url); return buf; },
    e => { segInflight.delete(url); throw e; }
  );
  segInflight.set(url, p);
  return p;
}

function prefetchAround(segUrl) {
  const pos = segIndex.get(segUrl);
  if (!pos) return;
  const list = segOrder.get(pos.pl);
  if (!list) return;
  for (let k = pos.i + 1; k <= Math.min(pos.i + PREFETCH_AHEAD, list.length - 1); k++) {
    const u = list[k];
    if (segCache.has(u) || segInflight.has(u) || epiBySeg.has(u)) continue; // 内存/在途/整集文件: 跳过
    fetchSegment(u).catch(() => {});
  }
}

/* ---------------- 磁盘缓存策略 ----------------
 * 只有"手动缓存"会写磁盘, 而且是整集一个 .ts 单文件(见下方整集缓存)。
 * 边播边落的散片(cache/seg)与 playlist 文本缓存(cache/m3u8)已移除:
 * 播放时只在内存 LRU(60 片)+ 整集单文件里取数, 不产生任何新文件。
 * 这样磁盘上只有你主动缓存的东西, 删一集就是删一个文件。 */
/* ---------------- 整集单文件缓存 ----------------
 * 分片落盘会把一集拆成几百个小文件, 想清缓存就得逐个删, 磁盘也碎。
 * 整集缓存改为: 一集一个 .ts 单文件(cache/episodes/<sha1>.ts) + 同名 .json 索引,
 * 索引记录每片在单文件里的 [offset, length] 与原始 playlist 文本。
 * 播放时按分片 URL 反查索引, 从单文件里读对应区间喂给播放器, 对外仍是原来的 m3u8 分片,
 * 前端零改动; 想删缓存直接删这一集的两个文件即可。单文件不做自动淘汰,
 * 由用户显式删除(整集缓存属于"主动下载", 不该被悄悄删掉)。 */
const EPI_DIR = path.join(CACHE_DIR, 'episodes');
const epiHash = pl => crypto.createHash('sha1').update(pl).digest('hex');
const epiTsPath = pl => path.join(EPI_DIR, epiHash(pl) + '.ts');
const epiMetaPath = pl => path.join(EPI_DIR, epiHash(pl) + '.json');
const epiIndex = new Map();  // 媒体 playlist -> 索引(含 segments/byUrl)
const epiBySeg = new Map();  // 分片 URL -> { pl, i }
const epiPending = new Set(); // 正在合并进单文件的分片: 不再散落写小分片文件
let epiBytes = 0;            // 单文件总字节(启动扫描 + 下载累加)

function epiRegister(pl, meta) {
  meta.byUrl = new Map();
  meta.segments.forEach((s, i) => { meta.byUrl.set(s.url, i); epiBySeg.set(s.url, { pl, i }); });
  epiIndex.set(pl, meta);
  // 登记分片顺序: 播放时 prefetchAround / segIndex 兜底都依赖它
  segOrder.set(pl, meta.segments.map(s => s.url));
  meta.segments.forEach((s, i) => segIndex.set(s.url, { pl, i }));
}

function epiUnregister(pl) {
  const meta = epiIndex.get(pl);
  if (!meta) return;
  for (const k of meta.byUrl.keys()) epiBySeg.delete(k);
  epiIndex.delete(pl);
  epiBytes -= meta.totalBytes || 0;
  segOrder.delete(pl);
}

// 从单文件读一片: 命中返回 Buffer, 未命中/文件缺失返回 null(调用方回退到回源)
function readEpisodeSegment(url) {
  const hit = epiBySeg.get(url);
  if (!hit) return Promise.resolve(null);
  const meta = epiIndex.get(hit.pl);
  const seg = meta && meta.segments[hit.i];
  if (!seg) return Promise.resolve(null);
  return fs.promises.open(epiTsPath(hit.pl), 'r').then(async fh => {
    try {
      const buf = Buffer.allocUnsafe(seg.length);
      const r = await fh.read(buf, 0, seg.length, seg.offset);
      return r.bytesRead === seg.length ? buf : null;
    } finally { fh.close().catch(() => {}); }
  }).catch(() => null);
}

function loadEpisodeIndex() { // 启动扫描: 只读索引, 不读 .ts 内容
  let names = [];
  try { names = fs.readdirSync(EPI_DIR); } catch { return; }
  epiBytes = 0;
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(EPI_DIR, n), 'utf8'));
      if (!meta.pl || !Array.isArray(meta.segments) || !meta.segments.length) continue;
      if (!fs.existsSync(epiTsPath(meta.pl))) continue; // 数据文件被删: 索引作废
      epiRegister(meta.pl, meta);
      epiBytes += meta.totalBytes || 0;
    } catch {}
  }
}

// 该集对应的"媒体 playlist 地址"(即单文件名对应的 key): 反查索引或解析 m3u8
async function mediaPlaylistOf(url) {
  if (epiIndex.has(url)) return url;
  const hit = epiBySeg.get(url);
  if (hit) return hit.pl;
  try { return (await fetchPlaylistMedia(url)).pl; } catch { return null; }
}

// 删除某集单文件缓存(播放索引同步注销); 返回是否真的删了东西
async function epiRemove(pl) {
  const meta = epiIndex.get(pl);
  epiUnregister(pl);
  let removed = !!meta;
  for (const f of [epiTsPath(pl), epiMetaPath(pl)]) {
    try { await fs.promises.unlink(f); removed = true; } catch {}
  }
  return removed;
}

/* playlist 文本获取: 已整集缓存的集直接用索引里存的原文(零回源);
 * 其余情况一律从上游取 —— 播放时不写任何文件(原有的 cache/m3u8 文本缓存已移除)。 */
async function getM3u8Text(url) {
  const epi = epiIndex.get(url);
  if (epi && epi.text) return epi.text;
  return fetchText(url);
}

/* 缓存目录迁移: 上次目录记录在 data/config.json, 与本次 CACHE_DIR 不同则把旧缓存 mv 过去 */
function samePath(a, b) {
  const ra = path.resolve(a), rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}
function isInside(parent, child) {
  const r = path.relative(parent, child);
  return r !== '' && !r.startsWith('..') && !path.isAbsolute(r);
}
function moveInto(srcDir, dstDir) { // rename 失败(跨盘/目标已存在)时逐项合并移动
  if (samePath(srcDir, dstDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir)) {
    const s = path.join(srcDir, name), t = path.join(dstDir, name);
    try { fs.renameSync(s, t); continue; } catch {}
    if (fs.statSync(s).isDirectory()) moveInto(s, t);
    else { try { fs.copyFileSync(s, t); fs.unlinkSync(s); } catch {} }
  }
}
function rmTree(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch {}
  try { fs.rmdirSync(dir, { recursive: true }); } catch {}
}
function migrateCacheDir() {
  const conf = loadConfig();
  const oldDir = conf.cacheDir;
  if (oldDir && !samePath(oldDir, CACHE_DIR) && fs.existsSync(oldDir)) {
    if (isInside(CACHE_DIR, oldDir) || isInside(oldDir, CACHE_DIR)) {
      console.error(`缓存目录新旧嵌套(${oldDir} ↔ ${CACHE_DIR}), 跳过迁移, 请改用互不包含的目录`);
    } else {
      console.log(`缓存目录变更: ${oldDir} → ${CACHE_DIR}, 正在迁移...`);
      try {
        fs.mkdirSync(path.dirname(CACHE_DIR), { recursive: true });
        fs.renameSync(oldDir, CACHE_DIR); // 同盘且目标不存在: mv 原子改名, 秒迁
      } catch {
        moveInto(oldDir, CACHE_DIR);      // 跨盘或目标已存在: 逐项合并
        rmTree(oldDir);
      }
      console.log('缓存目录迁移完成');
    }
  }
  saveConfig({ ...conf, cacheDir: CACHE_DIR });
}

/* ---------------- 手动缓存任务(整集预下载, 不播放也能缓存) ----------------
 * 页面点"缓存"→ 解析该集 m3u8 拿到全部分片 URL → 排队逐集下载(复用
 * fetchSegment), 按顺序拼成 cache/episodes/<sha1>.ts 单文件 + 偏移索引。
 * 之后重看该集时从单文件读区间秒播, 想清缓存直接删这一个 .ts 文件。
 * 同一时刻只下载一集(片内 SEG_TASK_WORKERS 并发), 排队 FIFO, 避免挤占播放带宽;
 * 任务记录存 data/cache-tasks.json, 重启后仍显示各集缓存状态。 */
const CACHE_TASKS_FILE = path.join(DATA_DIR, 'cache-tasks.json');
const SEG_TASK_WORKERS = 4;    // 单集内并发取片数
const MAX_TASK_WORKERS = 2;    // 同时下载的集数(2 路 x 4 并发 = 8 在途, 实测打满本机 ~2.3MB/s 带宽)
const cacheTasks = new Map();  // key -> 任务(含已完成记录, 供页面显示"已缓存")
const cacheQueue = [];         // 排队中的任务 key(FIFO)
const cacheRunning = new Set(); // 正在下载的任务 key(最多 MAX_TASK_WORKERS 个)

const taskKey = (file, videoId, gi, i) => `${file}::${videoId}::${gi}::${i}`;
const nowStr = () => new Date().toLocaleString('zh-CN', { hour12: false });

// 把一集加入缓存队列; 已完整缓存的集直接返回 done 任务, 不重复下载
function enqueueCacheTask({ file, videoId, gi, ei, v, ep }) {
  const key = taskKey(file, videoId, gi, ei);
  const meta = findEpisodeMeta(file, videoId, ep.url);
  if (meta) {
    const done = cacheTasks.get(key) || {
      key, file, videoId, name: v.name, pic: v.pic || '',
      groupIndex: gi, episodeIndex: ei, episodeName: ep.name, url: ep.url,
      done: 0, total: 0, bytes: 0, sizeMB: 0,
    };
    done.status = 'done';
    done.done = meta.segments.length;
    done.total = meta.segments.length;
    done.sizeMB = +((meta.totalBytes || 0) / 1048576).toFixed(1);
    done.episodeFile = epiTsPath(meta.pl);
    done.error = '';
    done.updatedAt = nowStr();
    cacheTasks.set(key, done);
    persistCacheTasks(true);
    return done;
  }
  const exist = cacheTasks.get(key);
  if (exist && (exist.status === 'queued' || exist.status === 'running')) return exist; // 已在队列: 不重复排队
  const task = {
    key, file, videoId,
    name: v.name, pic: v.pic || '',
    groupIndex: gi, episodeIndex: ei,
    episodeName: ep.name, url: ep.url,
    status: 'queued', total: 0, done: 0, bytes: 0, sizeMB: 0, error: '',
    updatedAt: nowStr(),
  };
  cacheTasks.set(key, task);
  cacheQueue.push(key);
  persistCacheTasks(true);
  pumpCacheQueue();
  return task;
}

function findEpisodeMeta(file, videoId, epUrl) {
  for (const m of epiIndex.values()) {
    if (m.url === epUrl) return m;
  }
  return null;
}

function loadCacheTasks() {
  try {
    const conf = JSON.parse(fs.readFileSync(CACHE_TASKS_FILE, 'utf8'));
    for (const [k, t] of Object.entries(conf.items || {})) {
      const meta = t.url ? findEpisodeMeta(t.file, t.videoId, t.url) : null;
      if (meta) { // 单文件已完整落盘: 直接算完成, 覆盖重启前的中断/排队状态
        t.status = 'done';
        t.done = meta.segments.length;
        t.total = meta.segments.length;
        t.sizeMB = +((meta.totalBytes || 0) / 1048576).toFixed(1);
        t.error = '';
      } else if (t.status === 'running' || t.status === 'queued') {
        // 重启前的下载无法续(单文件是半成品, 运行时已删), 标记中断供手动重试
        t.status = 'error';
        t.error = '服务重启, 任务中断';
      }
      cacheTasks.set(k, t);
    }
  } catch {}
}

/* 任务记录落盘: 原先每下载一波(4 片)就同步写一次, 两集并行时高频阻塞事件循环,
 * 实测把下载速率压到 1.0MB/s(带宽上限约 2.3MB/s)。改为节流异步落盘:
 * 高频调用只置脏标记, 最多每 1.5 秒真正写一次, 退出前尽量补写。 */
let persistTimer = null;
let persistDirty = false;

function persistCacheTasksNow() {
  const items = {};
  for (const [k, t] of cacheTasks) items[k] = t;
  const text = JSON.stringify({ items }, null, 1);
  fs.promises.mkdir(DATA_DIR, { recursive: true })
    .then(() => fs.promises.writeFile(CACHE_TASKS_FILE, text, 'utf8'))
    .catch(() => {});
}

function persistCacheTasks(force) {
  persistDirty = true;
  if (force) { // 关键节点(状态变更/入队/取消)立即落盘
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    persistDirty = false;
    persistCacheTasksNow();
    return;
  }
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (!persistDirty) return;
    persistDirty = false;
    persistCacheTasksNow();
  }, 1500);
}

function fetchText(url) {
  return new Promise((resolve, reject) => {
    upstream(url, null, up => {
      let body = '';
      up.on('data', c => body += c);
      up.on('end', () => up.statusCode === 200 ? resolve(body) : reject(new Error(`HTTP ${up.statusCode}`)));
      up.on('error', reject);
    }).on('error', reject);
  });
}

// 取媒体 playlist 本身与全部分片绝对 URL; 主 playlist(多码率)递归进第一个子 playlist
// 返回 { pl: 媒体 playlist 地址, text: 原始文本, segs: [分片绝对 URL] }
async function fetchPlaylistMedia(url, depth = 0) {
  const text = await getM3u8Text(url);
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.some(l => l.startsWith('#EXTINF'))) {
    return { pl: url, text, segs: lines.filter(l => !l.startsWith('#')).map(l => new URL(l, url).href) };
  }
  if (depth < 3) {
    for (const l of lines) {
      let sub = null;
      if (!l.startsWith('#')) sub = l;
      else if (/STREAM-INF/i.test(l)) { const m = l.match(/URI="([^"]+)"/); if (m) sub = m[1]; }
      if (sub) return fetchPlaylistMedia(new URL(sub, url).href, depth + 1);
    }
  }
  throw new Error('playlist 中未找到分片');
}

// 单集分片并发下载数: 实测并发 4 约 0.9MB/s(带宽上限), 8 会被 CDN 掐连接
const SEG_TASK_CONC = SEG_TASK_WORKERS;

async function fetchSegWithRetry(url, idx, total) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await fetchSegment(url); }
    catch (e) {
      if (attempt === 2) throw new Error(`第 ${idx + 1}/${total} 片下载失败: ${e.message}`);
      await new Promise(r => setTimeout(r, 500 * (attempt + 1))); // CDN 抖动: 退避重试
    }
  }
}

/* 整集下载: 分片按顺序拼成一个 .ts 单文件, 同时生成偏移索引。
 * 分片并发取、按顺序写, 保证单文件内顺序与 playlist 一致;
 * 中途取消/失败会清掉半成品(.part), 不留下无法播放的残缺文件。 */
async function runCacheTask(task) {
  task.status = 'running';
  task.updatedAt = nowStr();
  persistCacheTasks(true);
  const tsPath = epiTsPath(task.url);
  const partPath = tsPath + '.part';
  let handle = null;
  let segUrls = null;
  try {
    const { pl, text, segs } = await fetchPlaylistMedia(task.url);
    if (!segs.length) throw new Error('playlist 中没有分片');
    segUrls = segs;
    segs.forEach(u => epiPending.add(u)); // 这些分片只进单文件, 不落散片
    task.total = segs.length;
    task.done = 0; task.bytes = 0; task.sizeMB = 0;
    await fs.promises.mkdir(EPI_DIR, { recursive: true });
    await fs.promises.unlink(partPath).catch(() => {}); // 清掉上次中断的半成品
    handle = await fs.promises.open(partPath, 'w');

    const segments = new Array(segs.length); // 按分片下标占位, 保证单文件内顺序
    let offset = 0;
    let cursor = 0;                          // 下一个要写盘的分片下标
    let doneBytes = 0;
    const ready = new Map();                 // 已下载完但还没轮到写盘的分片: idx -> Buffer

    // 滑动窗口: 始终维持 SEG_TASK_CONC 个分片在途, 不再"等一批全部完成"
    // (波次模式会被最慢的一片拖住, 实测把速率压到 0.6~1.0MB/s)
    // flush 是串行的: 多个 worker 同时补位时用 flushing 标志排队, 避免重复写同一片
    let flushing = false;
    const flush = async () => {
      if (flushing) return;
      flushing = true;
      try {
        while (ready.has(cursor)) {
          const buf = ready.get(cursor);
          ready.delete(cursor);
          await handle.write(buf, 0, buf.length, offset);
          segments[cursor] = { url: segs[cursor], offset, length: buf.length };
          offset += buf.length;
          doneBytes += buf.length;
          cursor++;
        }
      } finally {
        flushing = false;
        task.done = cursor;
        task.bytes = doneBytes;
        task.sizeMB = +(doneBytes / 1048576).toFixed(1);
        task.updatedAt = nowStr();
      }
    };

    let nextIdx = 0;
    const worker = async () => {
      while (task.status === 'running') {
        const i = nextIdx++;
        if (i >= segs.length) return;
        const buf = await fetchSegWithRetry(segs[i], i, segs.length);
        if (task.status !== 'running') return; // 已取消: 丢掉在途结果
        ready.set(i, buf);
        await flush();
        persistCacheTasks();
      }
    };
    await Promise.all(Array.from({ length: Math.min(SEG_TASK_CONC, segs.length) }, worker));
    while (flushing) await new Promise(r => setTimeout(r, 20)); // 等最后一次写盘收尾
    await flush();
    await handle.close();
    handle = null;

    if (task.status !== 'running') { // 已取消: 删除半成品
      await fs.promises.unlink(partPath).catch(() => {});
      return;
    }

    await fs.promises.rename(partPath, tsPath);
    const meta = {
      pl, url: task.url, text,
      file: task.file || '', videoId: task.videoId || '',
      groupIndex: task.groupIndex | 0, episodeIndex: task.episodeIndex | 0,
      name: task.name || '', episodeName: task.episodeName || '',
      segments, totalBytes: offset,
      createdAt: nowStr(),
    };
    await fs.promises.writeFile(epiMetaPath(pl), JSON.stringify(meta), 'utf8');
    epiUnregister(pl); // 重新下载同一集: 先注销旧索引, 避免旧分片 URL 残留
    epiRegister(pl, meta);
    epiBytes += offset;
    task.status = 'done';
    task.error = '';
  } catch (e) {
    if (handle) await handle.close().catch(() => {});
    await fs.promises.unlink(partPath).catch(() => {});
    if (task.status === 'running') { task.status = 'error'; task.error = e.message; }
  } finally {
    // 只清本任务登记的分片(多任务并行时不能 clear, 会误伤其他任务);
    // 取 playlist 就失败时 segUrls 为空, 本来就没登记过
    if (segUrls) segUrls.forEach(u => epiPending.delete(u));
  }
  task.updatedAt = nowStr();
  persistCacheTasks(true);
}

/* 队列调度: 同时跑最多 MAX_TASK_WORKERS 集(2 集 x 4 并发 = 8 个分片在途)。
 * 实测同一 CDN 内超过 ~12 在途反而变慢(本机带宽 ~2.3MB/s 才是瓶颈),
 * 所以靠"多集并行 + 每集小并发"而不是把单集并发开大。 */
function pumpCacheQueue() {
  while (cacheRunning.size < MAX_TASK_WORKERS && cacheQueue.length) {
    const key = cacheQueue.shift();
    const task = cacheTasks.get(key);
    if (!task || task.status !== 'queued') continue; // 已取消/移除: 跳过继续填充
    cacheRunning.add(key);
    runCacheTask(task).catch(e => {
      task.status = 'error'; task.error = e.message; task.updatedAt = nowStr(); persistCacheTasks(true);
    }).finally(() => {
      cacheRunning.delete(key);
      pumpCacheQueue(); // 空出一个位置: 立即补下一个
    });
  }
}

/* ---------------- m3u8 重写 ---------------- */
const wrapProxy = u => '/proxy?url=' + encodeURIComponent(u);

function rewriteM3u8(text, base) {
  const absSegs = [];
  const out = text.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (m, uri) => `URI="${wrapProxy(new URL(uri, base).href)}"`);
    }
    const abs = new URL(t, base).href;
    absSegs.push(abs);
    return wrapProxy(abs);
  }).join('\n');
  // 媒体 playlist(含分片)才记录分片顺序, 供预取定位
  if (text.includes('#EXTINF') && absSegs.length) {
    segOrder.set(base, absSegs);
    absSegs.forEach((u, i) => segIndex.set(u, { pl: base, i }));
  }
  return out;
}

/* ---------------- HTTP 基础 ---------------- */
function json(res, code, obj) {
  if (res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const c = [];
    req.on('data', d => c.push(d));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end('not found');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

function handleProxy(req, res, target) {
  const isM3u8 = /\.m3u8(\?|$)/i.test(target);
  // 分片判定: 常规扩展名 + 无扩展名 + segIndex 已登记的兜底
  // (部分源把分片伪装成 .jpeg 等图片后缀, 只认扩展名会整体绕过缓存/预取)
  const isSeg = !req.headers.range && !/\.mp4(\?|$)/i.test(target) &&
                (/\.(ts|m4s|aac|trp|buf)(\?|$)/i.test(target) || !/\.[a-z0-9]{2,5}(\?|$)/i.test(target) ||
                 segIndex.has(target));

  if (isM3u8) {
    getM3u8Text(target).then(text => {
      if (res.writableEnded) return;
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(rewriteM3u8(text, target));
    }).catch(e => {
      if (!res.headersSent) json(res, 502, { error: e.message });
      else res.destroy();
    });
    return;
  }

  // 媒体分片: 走单飞+缓存, 命中即回, 并触发后续分片预取
  if (isSeg) {
    fetchSegment(target).then(buf => {
      if (res.writableEnded || res.headersSent) return;
      res.writeHead(200, {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': segMeta.get(target) || 'video/mp2t',
        'Content-Length': buf.length,
        'Accept-Ranges': 'none',
      });
      res.end(buf);
      prefetchAround(target);
    }).catch(e => json(res, 502, { error: e.message }));
    return;
  }

  // 其他资源(mp4 拖动/带 Range): 直通流式
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  upstream(target, headers, up => {
    const h = { 'Access-Control-Allow-Origin': '*', 'Content-Type': up.headers['content-type'] || 'application/octet-stream' };
    if (up.headers['content-length']) h['Content-Length'] = up.headers['content-length'];
    if (up.headers['content-range']) h['Content-Range'] = up.headers['content-range'];
    if (up.headers['accept-ranges']) h['Accept-Ranges'] = up.headers['accept-ranges'];
    res.writeHead(up.statusCode || 200, h);
    up.pipe(res);
    // 客户端断开(seek/切集/关页面)时释放上游连接
    res.on('close', () => up.destroy());
  }).on('error', e => {
    if (!res.headersSent) json(res, 502, { error: e.message });
    else res.destroy();
  });
}

/* ---------------- 路由 ---------------- */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    if (p === '/api/library') {
      return json(res, 200, { libs: loadLibraries() });
    }

    if (p === '/api/video') {
      const file = u.searchParams.get('file');
      const id = u.searchParams.get('id');
      const lib = loadLibraries().find(l => l.file === file);
      const v = lib && lib.videos.find(x => x.id === id);
      if (!v) return json(res, 404, { error: '影片不存在' });
      const h = loadHistory();
      const key = `${file}::${id}`;
      return json(res, 200, { video: v, progress: h.items[key] || null });
    }

    if (p === '/api/history' && req.method === 'GET') {
      const h = loadHistory();
      const list = Object.entries(h.items)
        .map(([key, it]) => ({ key, ...it }))
        .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      return json(res, 200, { items: list });
    }

    if (p === '/api/history' && req.method === 'POST') {
      const body = await readBody(req);
      const h = loadHistory();
      if (body.action === 'clear') {
        h.items = {};
      } else if (body.action === 'remove') {
        delete h.items[body.key];
      } else { // save
        const key = `${body.file}::${body.videoId}`;
        const prev = h.items[key] || {};
        h.items[key] = {
          file: body.file, videoId: body.videoId,
          name: body.name || prev.name || '', pic: body.pic || prev.pic || '',
          episodeIndex: body.episodeIndex ?? prev.episodeIndex ?? 0,
          episodeName: body.episodeName || prev.episodeName || '',
          position: body.position ?? prev.position ?? 0,
          duration: body.duration ?? prev.duration ?? 0,
          finished: !!body.finished,
          updatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
        };
      }
      saveHistory(h);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/cache/tasks' && req.method === 'GET') {
      const items = [...cacheTasks.values()]
        .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      return json(res, 200, { items });
    }

    if (p === '/api/cache/task' && req.method === 'POST') {
      const body = await readBody(req);
      const gi = body.groupIndex | 0, ei = body.episodeIndex | 0;
      const key = taskKey(body.file || '', body.videoId || '', gi, ei);
      if (body.action === 'start') {
        const lib = loadLibraries().find(l => l.file === body.file);
        const v = lib && lib.videos.find(x => x.id === body.videoId);
        const g = v && (v.groups || [])[gi];
        const ep = g && (g.episodes || [])[ei];
        if (!ep || !ep.url) return json(res, 404, { error: '未找到该分集' });
        return json(res, 200, { task: enqueueCacheTask({ file: body.file, videoId: body.videoId, gi, ei, v, ep }) });
      }
      if (body.action === 'startSeason') { // 整季批量: 一次性把全部未缓存的集加入队列
        const lib = loadLibraries().find(l => l.file === body.file);
        const v = lib && lib.videos.find(x => x.id === body.videoId);
        const g = v && (v.groups || [])[gi];
        if (!g) return json(res, 404, { error: '未找到该影片' });
        const added = [];
        (g.episodes || []).forEach((ep, i) => {
          if (!ep || !ep.url) return;
          const t = enqueueCacheTask({ file: body.file, videoId: body.videoId, gi, ei: i, v, ep });
          if (t && t.status === 'queued') added.push(i);
        });
        return json(res, 200, { ok: true, queued: added.length, total: (g.episodes || []).length });
      }
      if (body.action === 'cancel') {
        const t = cacheTasks.get(key);
        if (t && (t.status === 'queued' || t.status === 'running')) {
          const qi = cacheQueue.indexOf(key);
          if (qi >= 0) cacheQueue.splice(qi, 1);
          t.status = 'canceled'; // 下载循环检测到后自动收尾
          t.updatedAt = nowStr();
          persistCacheTasks(true);
        }
        return json(res, 200, { ok: true });
      }
      if (body.action === 'remove') {
        const t = cacheTasks.get(key);
        if (t && (t.status === 'queued' || t.status === 'running')) {
          const qi = cacheQueue.indexOf(key);
          if (qi >= 0) cacheQueue.splice(qi, 1);
          t.status = 'canceled';
        }
        cacheTasks.delete(key);
        persistCacheTasks(true);
        return json(res, 200, { ok: true });
      }
      if (body.action === 'clearErrors') { // 清掉失败/中断记录, 页面不再显示红角标
        let n = 0;
        for (const [k, t] of [...cacheTasks]) {
          if (t.status === 'error' || t.status === 'canceled') { cacheTasks.delete(k); n++; }
        }
        persistCacheTasks(true);
        return json(res, 200, { ok: true, cleared: n });
      }
      if (body.action === 'delete') { // 删除该集的整集单文件缓存(磁盘上直接少一个大文件)
        const t = cacheTasks.get(key);
        if (t && (t.status === 'queued' || t.status === 'running')) {
          const qi = cacheQueue.indexOf(key);
          if (qi >= 0) cacheQueue.splice(qi, 1);
          t.status = 'canceled';
        }
        const lib = loadLibraries().find(l => l.file === body.file);
        const v = lib && lib.videos.find(x => x.id === body.videoId);
        const ep = v && v.groups && v.groups[gi] && v.groups[gi].episodes[ei];
        let freedMB = 0;
        if (ep) { // 按该集 playlist 找到对应单文件
          const pls = new Set([ep.url]);
          const media = await mediaPlaylistOf(ep.url);
          if (media) pls.add(media);
          for (const pl of pls) {
            const meta = epiIndex.get(pl);
            if (meta) freedMB += (meta.totalBytes || 0) / 1048576;
            await epiRemove(pl);
          }
        }
        cacheTasks.delete(key);
        persistCacheTasks(true);
        return json(res, 200, { ok: true, freedMB: +freedMB.toFixed(1) });
      }
      return json(res, 400, { error: 'bad action' });
    }

    if (p === '/api/cache') {
      const epiList = [...epiIndex.values()].map(m => ({
        pl: m.pl, url: m.url, file: m.file, videoId: m.videoId,
        groupIndex: m.groupIndex | 0, episodeIndex: m.episodeIndex | 0,
        name: m.name, episodeName: m.episodeName,
        sizeMB: +((m.totalBytes || 0) / 1048576).toFixed(1),
        segs: m.segments.length, createdAt: m.createdAt,
      }));
      return json(res, 200, {
        dir: CACHE_DIR,
        enabled: cacheDirReady,
        // 整集单文件: 一集一个 .ts, 直接删文件即可清缓存
        episodes: epiList,
        episodesMB: +((epiBytes) / 1048576).toFixed(1),
        episodesDir: EPI_DIR,
      });
    }

    if (p === '/proxy') {
      const target = u.searchParams.get('url');
      if (!target || !/^https?:\/\//.test(target)) return json(res, 400, { error: 'bad url' });
      return handleProxy(req, res, target);
    }

    if (req.method === 'GET') return serveStatic(res, p);
    res.writeHead(405); res.end();
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

/* ---------------- 全局异常兜底 ----------------
 * 本服务长期挂着供电视/手机播放, 不能静默退出。
 * 未捕获异常/Promise 拒绝: 记录到 data/crash.log 并保持存活(本地播放服务可接受的降级)。 */
function logCrash(kind, err) {
  const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${kind}: ${err && (err.stack || err.message || err)}\n`;
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.appendFileSync(path.join(DATA_DIR, 'crash.log'), line); } catch {}
  console.error(line);
}
process.on('uncaughtException', e => logCrash('uncaughtException', e));
process.on('unhandledRejection', e => logCrash('unhandledRejection', e));

/* ---------------- 启动 ---------------- */
migrateCacheDir();    // 上次缓存目录与本次不同: 把旧缓存 mv 到新目录
let cacheDirReady = true;  // 缓存目录不可用时只影响手动缓存, 播放照常(纯内存+回源)
try {
  fs.mkdirSync(EPI_DIR, { recursive: true });
} catch (e) {
  cacheDirReady = false;
  console.error(`缓存目录创建失败(${e.message}), 手动缓存不可用`);
}
loadEpisodeIndex();   // 载入整集单文件索引(一集一个 .ts)
loadCacheTasks();     // 载入手动缓存任务记录(重启前未完成的标记为中断)

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 被占用 — 可能已有一个服务在跑, 或被其他程序占用。`);
    console.error(`  换端口: PORT=9000 node server.js`);
    process.exit(1);
  }
  logCrash('server.error', e);
});

server.listen(PORT, HOST, () => {
  const urls = HOST === '0.0.0.0'
    ? [`http://127.0.0.1:${PORT}`, ...lanAddresses().map(ip => `http://${ip}:${PORT}`)]
    : [`http://${HOST}:${PORT}`];
  console.log('影视工具已启动:');
  urls.forEach(u => console.log(`  ${u}`));
  console.log(`缓存目录: ${CACHE_DIR}(只有手动缓存会写盘)`);
  console.log(`整集缓存: ${epiIndex.size} 集 / ${Math.round(epiBytes / 1048576)}MB(一集一个 .ts, 位于 ${EPI_DIR})`);
  const libs = loadLibraries();
  console.log(`片库: ${libs.map(l => `${l.file}(${l.videos.length}部)`).join(', ') || '无 — 先运行 node crawl.js'}`);

  if (!process.env.NO_OPEN) {
    const url = urls[0];
    const cmd = process.platform === 'darwin' ? `open "${url}"`
      : process.platform === 'win32' ? `start "" "${url}"`
        : `xdg-open "${url}"`;
    exec(cmd, () => {});
  }
});
