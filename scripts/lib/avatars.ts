/**
 * M2 头像本地化：按 wxid 下载已核实微信头像 CDN 原图，校验后本地缩放为固定规格 WebP，缓存、失败降级。
 *
 * 纪律（继承 chatlog-story-daily skill）：
 *   - 只接受已核实 HTTPS 主机（wx.qlogo.cn / mmhead.hk.wechat.com）的 URL；重定向每一跳都重新校验 host
 *   - Content-Type 必须 image/*，字节数上限 MAX_BYTES，魔数必须是 JPEG/PNG/GIF/WEBP，再交给 sharp 解码
 *   - 输出统一为 <hash>.webp（sha256(盐:wxid) 前 16 位），边长 OUTPUT_SIZE；重新编码顺带抹掉原图 EXIF 等元数据。
 *     public 产物已不含 wxid，文件名也不能暴露；盐只存本地缓存文件，不部署
 *   - 缓存按 (wxid, url, 规格) 命中则不重下；改 OUTPUT_SIZE/质量需同步 bump SPEC；缓存丢失则盐重生成、全量重下
 *   - 任何一步失败 → 该成员无头像（avatar=null），展示层降级首字母
 *   - 目录内不属于本次成员的旧文件会被清理，保证磁盘文件 == members.json 引用
 */

import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import sharp from "sharp";

export const ALLOWED_AVATAR_HOSTS: ReadonlySet<string> = new Set([
  "wx.qlogo.cn",
  "mmhead.hk.wechat.com",
]);
const MAX_BYTES = 1024 * 1024; // 原图 /0 实测最大 ~160 KB；留余量但挡住异常响应
const MAX_SOURCE_EDGE = 4096; // 解码前按头信息拒绝超大尺寸（防解压炸弹）
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 15_000;
const CONCURRENCY = 8;

/** 输出规格：边长 px 与 WebP 质量。改动后 bump SPEC 让缓存整体失效 */
const OUTPUT_SIZE = 256;
const WEBP_QUALITY = 82;
const SPEC = `webp-${OUTPUT_SIZE}-q${WEBP_QUALITY}`;

const OUTPUT_EXT = "webp";
// 宽松匹配（含哈希名与历史上的 wxid 名），保证旧命名规则的遗留文件也会被收尾清理
const AVATAR_FILE_RE = /^[A-Za-z0-9_\-@.]+\.(jpg|png|gif|webp)$/;

/** 缓存文件内容：文件名哈希盐 + wxid -> 上次成功处理的 URL、规格与落盘文件名 */
interface AvatarCache {
  /** 文件名 = sha256(`${salt}:${wxid}`) 前 16 位。盐随缓存持久化，只存本地 */
  salt: string;
  entries: Record<string, { url: string; spec: string; file: string }>;
}

export interface AvatarSyncOptions {
  /** 头像落盘目录（站点 public/avatars） */
  dir: string;
  /** 缓存记录文件（不部署） */
  cacheFile: string;
  log: (msg: string) => void;
}

export interface AvatarSyncResult {
  /** wxid -> 文件名（不含目录），仅含成功落盘者 */
  files: Map<string, string>;
  stats: { cached: number; downloaded: number; failed: number; pruned: number };
  failures: Array<{ wxid: string; reason: string }>;
}

// ---------- 校验 ----------

export function isAllowedAvatarUrl(u: string): boolean {
  try {
    const p = new URL(u);
    return p.protocol === "https:" && ALLOWED_AVATAR_HOSTS.has(p.hostname);
  } catch {
    return false;
  }
}

/** 按魔数确认是受支持的图片格式；识别不出视为非法，不交给解码器 */
function looksLikeImage(b: Uint8Array): boolean {
  if (b.length < 12) return false;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true; // JPEG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true; // PNG
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return true; // GIF
  const riff = b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46;
  const webp = b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
  return riff && webp;
}

/** 流式读取响应体，超过上限立即中止（不信任 Content-Length） */
async function readCapped(body: ReadableStream<Uint8Array> | null, cap: number): Promise<Buffer> {
  if (!body) throw new Error("空响应体");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      throw new Error(`超过大小上限 ${cap} B`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// ---------- 下载 ----------

async function fetchImage(url: string): Promise<Buffer> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedAvatarUrl(current)) throw new Error(`URL 不在白名单: ${current}`);
    const res = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "user-agent": "wegroup-members/0.1" },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error(`HTTP ${res.status} 无 Location`);
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.startsWith("image/")) throw new Error(`Content-Type 非图片: ${ct || "(空)"}`);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_BYTES) throw new Error(`Content-Length ${declared} 超上限`);
    const bytes = await readCapped(res.body, MAX_BYTES);
    if (!looksLikeImage(bytes)) throw new Error("魔数非 JPEG/PNG/GIF/WEBP");
    return bytes;
  }
  throw new Error(`重定向超过 ${MAX_REDIRECTS} 次`);
}

// ---------- 缩放 ----------

/** 解码 → 居中裁方 → 缩放到 OUTPUT_SIZE → WebP。不保留任何元数据 */
async function toThumbnail(src: Buffer): Promise<Buffer> {
  const meta = await sharp(src, {
    animated: false,
    limitInputPixels: MAX_SOURCE_EDGE ** 2,
  }).metadata();
  if (!meta.width || !meta.height) throw new Error("无法读取图片尺寸");
  if (meta.width > MAX_SOURCE_EDGE || meta.height > MAX_SOURCE_EDGE) {
    throw new Error(`源图 ${meta.width}x${meta.height} 超过 ${MAX_SOURCE_EDGE}`);
  }
  return sharp(src, { animated: false })
    .rotate() // 按 EXIF 方向摆正后再丢元数据
    .resize(OUTPUT_SIZE, OUTPUT_SIZE, {
      fit: "cover",
      position: "centre",
      withoutEnlargement: false,
    })
    .webp({ quality: WEBP_QUALITY })
    .toBuffer();
}

// ---------- 缓存 ----------

function loadCache(path: string): AvatarCache {
  const fresh = (): AvatarCache => ({ salt: randomBytes(16).toString("hex"), entries: {} });
  if (!existsSync(path)) return fresh();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<AvatarCache> | null;
    if (raw && typeof raw.salt === "string" && raw.salt && typeof raw.entries === "object") {
      return { salt: raw.salt, entries: raw.entries ?? {} };
    }
  } catch {
    // 损坏的缓存按不存在处理
  }
  return fresh(); // 旧格式（无盐）整体作废：文件名规则已变，重新下载
}

/** 头像落盘文件名：盐化哈希，不暴露 wxid */
function fileNameFor(salt: string, wxid: string): string {
  const h = createHash("sha256").update(`${salt}:${wxid}`).digest("hex").slice(0, 16);
  return `${h}.${OUTPUT_EXT}`;
}

// ---------- 主流程 ----------

/**
 * @param urls wxid -> 头像 URL（调用方已按 chatroom_member 校验成员身份）
 */
export async function syncAvatars(
  urls: Map<string, string>,
  opts: AvatarSyncOptions,
): Promise<AvatarSyncResult> {
  mkdirSync(opts.dir, { recursive: true });
  const cache = loadCache(opts.cacheFile);
  const result: AvatarSyncResult = {
    files: new Map(),
    stats: { cached: 0, downloaded: 0, failed: 0, pruned: 0 },
    failures: [],
  };

  const queue = [...urls.entries()];

  async function processOne(wxid: string, url: string): Promise<void> {
    const file = fileNameFor(cache.salt, wxid);
    // 缓存命中：同 URL、同规格、文件名未变（盐未变）、文件仍在
    const hit = cache.entries[wxid];
    if (
      hit &&
      hit.url === url &&
      hit.spec === SPEC &&
      hit.file === file &&
      existsSync(join(opts.dir, file))
    ) {
      result.files.set(wxid, file);
      result.stats.cached++;
      return;
    }
    try {
      const raw = await fetchImage(url);
      const out = await toThumbnail(raw);
      const tmp = join(opts.dir, `${file}.tmp`);
      writeFileSync(tmp, out);
      renameSync(tmp, join(opts.dir, file)); // 原子落盘，避免半截文件；旧命名的遗留文件由收尾清理删除
      cache.entries[wxid] = { url, spec: SPEC, file };
      result.files.set(wxid, file);
      result.stats.downloaded++;
    } catch (e) {
      delete cache.entries[wxid];
      result.stats.failed++;
      result.failures.push({ wxid, reason: e instanceof Error ? e.message : String(e) });
    }
  }

  // 固定并发的简易工作池
  async function worker(): Promise<void> {
    for (;;) {
      const next = queue.shift();
      if (!next) return;
      await processOne(next[0], next[1]);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // 清理：目录内不属于本次结果的头像文件（退群者、下载失败者的旧文件、残留 .tmp）
  const keep = new Set(result.files.values());
  for (const name of readdirSync(opts.dir)) {
    const isAvatar = AVATAR_FILE_RE.test(name);
    const isTmp = name.endsWith(".tmp");
    if ((isAvatar && !keep.has(name)) || isTmp) {
      rmSync(join(opts.dir, name));
      result.stats.pruned++;
    }
  }
  for (const wxid of Object.keys(cache.entries)) {
    if (!result.files.has(wxid)) delete cache.entries[wxid];
  }

  writeFileSync(opts.cacheFile, `${JSON.stringify(cache, null, 2)}\n`);
  return result;
}
