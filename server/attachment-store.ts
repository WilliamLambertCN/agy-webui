import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AttachmentMeta, FilePreviewResponse } from '../shared/protocol.js';

export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15 MB per file
export const INLINE_TEXT_MAX_BYTES = 256 * 1024; // 256 KB threshold for inline embeddedContext
const MAX_STORE_ITEMS = 500;
const MAX_STORE_BYTES = 200 * 1024 * 1024; // 200 MB total owned temp storage cap
const STALE_FILE_AGE_MS = 24 * 60 * 60 * 1000; // 24h orphaned temp file sweep

// Only raster image MIME types are ever served with Content-Disposition: inline (never SVG/HTML)
const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

const SAFE_INLINE_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
]);

const SAFE_INLINE_MEDIA_MIMES = new Set([
  ...SAFE_INLINE_IMAGE_MIMES,
  ...SAFE_INLINE_VIDEO_MIMES,
]);

const EXT_TO_SAFE_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const EXT_TO_SAFE_VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
};

const KNOWN_TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.mdx',
  '.log',
  '.json',
  '.jsonc',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.csv',
  '.tsv',
  '.xml',
  '.svg',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.java',
  '.kt',
  '.kts',
  '.go',
  '.rs',
  '.c',
  '.h',
  '.cpp',
  '.cc',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.sql',
  '.graphql',
  '.gql',
  '.dockerfile',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.diff',
  '.patch',
  '.properties',
  '.gradle',
  '.env',
  '.example',
]);

const KNOWN_TEXT_MIMES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/sql',
  'application/x-sh',
  'application/x-httpd-php',
  'image/svg+xml',
]);

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/ogg': '.ogv',
  'application/pdf': '.pdf',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
};

export interface StoredAttachment extends AttachmentMeta {
  diskPath: string;
  owned: boolean; // Only temp files created by AttachmentStore may be unlinked on eviction/shutdown
  createdAt: number;
  workspacePath?: string; // Workspace trust boundary for session-scoped/historical read-only references (R12-07)
  sessionId?: string;
}

export class AttachmentError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function isValidAttachmentId(id: string | undefined): id is string {
  return typeof id === 'string' && /^[a-f0-9]{24}$/.test(id);
}

export function isSafeInlineImageMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  return SAFE_INLINE_IMAGE_MIMES.has(normalizeMimeType(mimeType));
}

export function isSafeInlineMediaMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  return SAFE_INLINE_MEDIA_MIMES.has(normalizeMimeType(mimeType));
}

export function normalizeMimeType(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return 'application/octet-stream';
  const base = raw.split(';')[0]?.trim().toLowerCase() || '';
  if (base === 'image/jpg') return 'image/jpeg';
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(base)) {
    return 'application/octet-stream';
  }
  return base;
}

/**
 * Resolves attachment MIME type with safe raster image extension fallback when browsers/mobile
 * file pickers omit `file.type` (resulting in `application/octet-stream`). Never falls back to SVG/HTML.
 */
export function resolveAttachmentMime(rawMimeType: string | undefined, rawName: string | undefined): string {
  const normalized = normalizeMimeType(rawMimeType);
  if (normalized !== 'application/octet-stream') return normalized;
  const ext = path.extname(rawName || '').toLowerCase();
  return EXT_TO_SAFE_IMAGE_MIME[ext] || EXT_TO_SAFE_VIDEO_MIME[ext] || normalized;
}

function getDefaultUploadsDir(): string {
  const uidSuffix = typeof process.getuid === 'function' ? `-${process.getuid()}` : '';
  return path.join(os.tmpdir(), `agy-webui-uploads${uidSuffix}`);
}

export function sanitizeAttachmentName(rawName: string | undefined, mimeType: string): string {
  const base = (rawName || '').replace(/\\/g, '/').split('/').pop() || '';
  let cleaned = '';
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i);
    const ch = base[i];
    if (code < 32 || code === 127 || '<>:"|?*'.includes(ch)) {
      cleaned += '_';
    } else {
      cleaned += ch;
    }
  }
  cleaned = cleaned.trim();
  if (cleaned && cleaned !== '.' && cleaned !== '..') {
    return cleaned.slice(0, 120);
  }
  const ext = MIME_TO_EXT[mimeType] || '';
  return `attachment${ext}`;
}

function toSafeDiskName(displayName: string): string {
  const ascii = displayName
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._-]+/, '')
    .slice(0, 64);
  return ascii || 'file.bin';
}

export function isLikelyTextBuffer(buf: Buffer, mimeType: string, fileName: string): boolean {
  if (SAFE_INLINE_IMAGE_MIMES.has(mimeType)) return false;
  if (mimeType === 'application/pdf') return false;

  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) return false;

  const ext = path.extname(fileName).toLowerCase();
  const baseLower = path.basename(fileName).toLowerCase();
  const looksTextByMeta =
    mimeType.startsWith('text/') ||
    KNOWN_TEXT_MIMES.has(mimeType) ||
    KNOWN_TEXT_EXTENSIONS.has(ext) ||
    baseLower === 'dockerfile' ||
    baseLower === 'makefile' ||
    baseLower === 'readme' ||
    baseLower === 'license';

  if (looksTextByMeta) return true;
  if (mimeType !== 'application/octet-stream') return false;

  // For untyped uploads, check valid UTF-8 with low control-character ratio
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(sample);
    let controlCount = 0;
    for (let i = 0; i < decoded.length; i++) {
      const code = decoded.charCodeAt(i);
      if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
        controlCount += 1;
      }
    }
    return decoded.length === 0 || controlCount / decoded.length < 0.02;
  } catch {
    return false;
  }
}

/**
 * Manages uploaded and ACP-replayed attachments in an isolated OS temp directory
 * (never writing into user Git workspaces) so chat snapshots stay tiny and attachments
 * load lazily only when clicked.
 */
export interface AttachmentStoreLimits {
  maxItems?: number;
  maxBytes?: number;
}

export class AttachmentStore {
  private readonly baseDir: string;
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private readonly items = new Map<string, StoredAttachment>();
  private readonly pinnedCounts = new Map<string, number>();
  private totalBytes = 0;

  constructor(baseDir: string = getDefaultUploadsDir(), limits?: AttachmentStoreLimits) {
    this.baseDir = baseDir;
    this.maxItems = Math.max(1, limits?.maxItems ?? MAX_STORE_ITEMS);
    this.maxBytes = Math.max(1, limits?.maxBytes ?? MAX_STORE_BYTES);
    void this.sweepStaleTempFiles();
  }

  private ensureDirSync(): void {
    try {
      const lst = fs.lstatSync(this.baseDir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new AttachmentError('附件临时目录异常，拒绝写入', 500);
      }
      if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) {
        throw new AttachmentError('附件临时目录属主异常，拒绝写入', 500);
      }
      return;
    } catch (err) {
      if (err instanceof AttachmentError) throw err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code && code !== 'ENOENT') throw err;
    }
    fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.baseDir, 0o700);
    } catch {
      // Best-effort on Windows / restricted filesystems
    }
  }

  private async sweepStaleTempFiles(): Promise<void> {
    try {
      const entries = await fsp.readdir(this.baseDir, { withFileTypes: true });
      const cutoff = Date.now() - STALE_FILE_AGE_MS;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const full = path.join(this.baseDir, entry.name);
        try {
          const st = await fsp.stat(full);
          if (st.mtimeMs < cutoff) {
            await fsp.unlink(full).catch(() => {});
          }
        } catch {
          // ignore per-file stat errors
        }
      }
    } catch {
      // baseDir may not exist yet
    }
  }

  saveBufferSync(buf: Buffer, rawName?: string, rawMimeType?: string): StoredAttachment {
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      throw new AttachmentError('上传文件不能为空', 400);
    }
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentError(`单文件大小不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB`, 413);
    }
    this.assertOwnedCapacity(buf.length);

    const mimeType = resolveAttachmentMime(rawMimeType, rawName);
    const name = sanitizeAttachmentName(rawName, mimeType);
    const kind: 'image' | 'file' = SAFE_INLINE_IMAGE_MIMES.has(mimeType) ? 'image' : 'file';
    const isText = kind === 'file' && isLikelyTextBuffer(buf, mimeType, name);
    const id = crypto.randomBytes(12).toString('hex');
    const diskPath = path.join(this.baseDir, `${id}-${toSafeDiskName(name)}`);

    this.ensureDirSync();
    try {
      fs.writeFileSync(diskPath, buf, { mode: 0o600 });
    } catch (err) {
      // Recover automatically if OS temp cleanup removed baseDir between ensureDirSync and writeFileSync
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        this.ensureDirSync();
        fs.writeFileSync(diskPath, buf, { mode: 0o600 });
      } else {
        throw err;
      }
    }

    const record: StoredAttachment = {
      attachmentId: id,
      kind,
      name,
      mimeType,
      size: buf.length,
      isText,
      diskPath,
      owned: true,
      createdAt: Date.now(),
    };
    this.registerRecord(record);
    return record;
  }

  async saveBuffer(buf: Buffer, rawName?: string, rawMimeType?: string): Promise<StoredAttachment> {
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      throw new AttachmentError('上传文件不能为空', 400);
    }
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentError(`单文件大小不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB`, 413);
    }
    this.assertOwnedCapacity(buf.length);

    const mimeType = resolveAttachmentMime(rawMimeType, rawName);
    const name = sanitizeAttachmentName(rawName, mimeType);
    const kind: 'image' | 'file' = SAFE_INLINE_IMAGE_MIMES.has(mimeType) ? 'image' : 'file';
    const isText = kind === 'file' && isLikelyTextBuffer(buf, mimeType, name);
    const id = crypto.randomBytes(12).toString('hex');
    const diskPath = path.join(this.baseDir, `${id}-${toSafeDiskName(name)}`);

    this.ensureDirSync();
    try {
      await fsp.writeFile(diskPath, buf, { mode: 0o600 });
    } catch (err) {
      // Recover automatically if OS temp cleanup removed baseDir between ensureDirSync and writeFile
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        this.ensureDirSync();
        await fsp.writeFile(diskPath, buf, { mode: 0o600 });
      } else {
        throw err;
      }
    }

    const record: StoredAttachment = {
      attachmentId: id,
      kind,
      name,
      mimeType,
      size: buf.length,
      isText,
      diskPath,
      owned: true,
      createdAt: Date.now(),
    };
    this.registerRecord(record);
    return record;
  }

  /**
   * Registers an existing read-only image file on disk (e.g. historical Antigravity `.user_uploaded/` media)
   * without copying or reading its bytes until lazily requested. Marked `owned: false` so eviction/shutdown
   * NEVER unlinks the original file. Records workspace/session ownership so trust revocation can invalidate
   * and block future reads (R12-07).
   */
  registerReadOnlyImage(
    realDiskPath: string,
    size: number,
    rawName?: string,
    owner?: { workspacePath?: string; sessionId?: string }
  ): StoredAttachment | null {
    if (!realDiskPath || size <= 0 || size > MAX_ATTACHMENT_BYTES) return null;
    const ext = path.extname(realDiskPath).toLowerCase();
    const mimeType = EXT_TO_SAFE_IMAGE_MIME[ext];
    if (!mimeType) return null;

    const id = crypto.createHash('sha256').update(`ro-img:${realDiskPath}`).digest('hex').slice(0, 24);
    const existing = this.items.get(id);
    if (existing) {
      if (owner?.workspacePath) existing.workspacePath = owner.workspacePath;
      if (owner?.sessionId) existing.sessionId = owner.sessionId;
      this.items.delete(id);
      this.items.set(id, existing);
      return existing;
    }

    const { pinnedItems } = this.getPinnedUsage();
    if (pinnedItems + 1 > this.maxItems) {
      return null;
    }

    const name = sanitizeAttachmentName(rawName || path.basename(realDiskPath), mimeType);
    const record: StoredAttachment = {
      attachmentId: id,
      kind: 'image',
      name,
      mimeType,
      size,
      isText: false,
      diskPath: realDiskPath,
      owned: false,
      createdAt: Date.now(),
      workspacePath: owner?.workspacePath,
      sessionId: owner?.sessionId,
    };
    this.registerRecord(record);
    return record;
  }

  saveBase64Sync(base64: string, rawName?: string, rawMimeType?: string): StoredAttachment | null {
    if (!base64 || typeof base64 !== 'string') return null;
    try {
      const buf = Buffer.from(base64, 'base64');
      if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) return null;
      return this.saveBufferSync(buf, rawName, rawMimeType);
    } catch {
      return null;
    }
  }

  saveTextSync(text: string, rawName?: string, rawMimeType = 'text/plain'): StoredAttachment | null {
    if (typeof text !== 'string') return null;
    try {
      const buf = Buffer.from(text, 'utf8');
      if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) return null;
      return this.saveBufferSync(buf, rawName || 'context.txt', rawMimeType);
    } catch {
      return null;
    }
  }

  pin(id: string): boolean {
    if (!isValidAttachmentId(id) || !this.items.has(id)) return false;
    this.pinnedCounts.set(id, (this.pinnedCounts.get(id) ?? 0) + 1);
    return true;
  }

  unpin(id: string): void {
    const cur = this.pinnedCounts.get(id);
    if (!cur) return;
    if (cur <= 1) {
      this.pinnedCounts.delete(id);
    } else {
      this.pinnedCounts.set(id, cur - 1);
    }
    this.evictIfNeeded();
  }

  isPinned(id: string): boolean {
    return (this.pinnedCounts.get(id) ?? 0) > 0;
  }

  private getPinnedUsage(): { pinnedItems: number; pinnedOwnedBytes: number } {
    let pinnedItems = 0;
    let pinnedOwnedBytes = 0;
    for (const [id, count] of this.pinnedCounts.entries()) {
      if (count <= 0) continue;
      const item = this.items.get(id);
      if (!item) continue;
      pinnedItems += 1;
      if (item.owned) {
        pinnedOwnedBytes += item.size;
      }
    }
    return { pinnedItems, pinnedOwnedBytes };
  }

  private assertOwnedCapacity(newSize: number): void {
    const { pinnedItems, pinnedOwnedBytes } = this.getPinnedUsage();
    if (pinnedItems + 1 > this.maxItems || pinnedOwnedBytes + newSize > this.maxBytes) {
      throw new AttachmentError('当前运行中回合占用的附件临时存储已达上限，请等待回合完成后重试', 507);
    }
  }

  private registerRecord(record: StoredAttachment): void {
    if (record.owned) {
      try {
        this.assertOwnedCapacity(record.size);
      } catch (err) {
        void fsp.unlink(record.diskPath).catch(() => {});
        throw err;
      }
    }
    this.items.set(record.attachmentId, record);
    if (record.owned) {
      this.totalBytes += record.size;
    }
    this.evictIfNeeded();
  }

  private evictIfNeeded(): void {
    while (this.items.size > this.maxItems || this.totalBytes > this.maxBytes) {
      let victimKey: string | undefined;
      if (this.totalBytes > this.maxBytes) {
        // When over owned byte budget, prefer evicting oldest unpinned owned temp file
        for (const [k, v] of this.items.entries()) {
          if (v.owned && !this.isPinned(k)) {
            victimKey = k;
            break;
          }
        }
      }
      if (!victimKey && this.items.size > this.maxItems) {
        for (const k of this.items.keys()) {
          if (!this.isPinned(k)) {
            victimKey = k;
            break;
          }
        }
      }
      if (!victimKey) break;
      const victim = this.items.get(victimKey);
      this.items.delete(victimKey);
      if (victim?.owned) {
        this.totalBytes = Math.max(0, this.totalBytes - victim.size);
        void fsp.unlink(victim.diskPath).catch(() => {});
      }
    }
  }

  /**
   * Revokes a registered attachment by ID. Only unlinks disk files when `owned === true`.
   */
  revoke(id: string): boolean {
    if (!isValidAttachmentId(id)) return false;
    const item = this.items.get(id);
    if (!item) return false;
    this.items.delete(id);
    this.pinnedCounts.delete(id);
    if (item.owned) {
      this.totalBytes = Math.max(0, this.totalBytes - item.size);
      void fsp.unlink(item.diskPath).catch(() => {});
    }
    return true;
  }

  /**
   * Revokes all registered attachments owned by a specific session (e.g. after workspace trust revocation).
   * Never unlinks `owned: false` read-only historical disk files (R12-07).
   */
  revokeBySession(sessionId: string): number {
    if (!sessionId) return 0;
    let removed = 0;
    for (const [id, item] of Array.from(this.items.entries())) {
      if (item.sessionId !== sessionId) continue;
      this.items.delete(id);
      this.pinnedCounts.delete(id);
      if (item.owned) {
        this.totalBytes = Math.max(0, this.totalBytes - item.size);
        void fsp.unlink(item.diskPath).catch(() => {});
      }
      removed += 1;
    }
    return removed;
  }

  get(id: string): StoredAttachment | undefined {
    if (!isValidAttachmentId(id)) return undefined;
    const item = this.items.get(id);
    if (!item) return undefined;
    // Refresh LRU order on access
    this.items.delete(id);
    this.items.set(id, item);
    return item;
  }

  async readBuffer(id: string): Promise<Buffer | null> {
    const item = this.get(id);
    if (!item) return null;
    try {
      return await fsp.readFile(item.diskPath);
    } catch {
      return null;
    }
  }

  async readTextPreview(id: string, maxBytes = 512 * 1024): Promise<FilePreviewResponse | null> {
    const item = this.get(id);
    if (!item) return null;
    if (!item.isText) {
      throw new AttachmentError('该附件为二进制文件，暂不支持文本预览，请直接下载查看', 415);
    }

    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(item.diskPath, 'r');
    } catch {
      return null;
    }

    let buf: Buffer;
    let totalSize: number;
    try {
      const stat = await handle.stat();
      totalSize = stat.size;
      const readLen = Math.min(stat.size, maxBytes);
      buf = Buffer.alloc(readLen);
      if (readLen > 0) {
        await handle.read(buf, 0, readLen, 0);
      }
    } finally {
      await handle.close();
    }

    const content = buf.toString('utf8');
    const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    const ext = path.extname(item.name).toLowerCase();

    return {
      path: item.diskPath,
      displayPath: item.name,
      workspaceName: '附件预览',
      content,
      totalLines,
      truncated: totalSize > maxBytes,
      isMarkdown: ext === '.md' || ext === '.markdown' || ext === '.mdx',
    };
  }

  toPublicMeta(item: StoredAttachment): AttachmentMeta {
    return {
      attachmentId: item.attachmentId,
      kind: item.kind,
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      isText: item.isText,
    };
  }

  dispose(): void {
    for (const item of this.items.values()) {
      if (!item.owned) continue;
      try {
        fs.unlinkSync(item.diskPath);
      } catch {
        // ignore cleanup errors on shutdown
      }
    }
    this.items.clear();
    this.pinnedCounts.clear();
    this.totalBytes = 0;
  }
}
