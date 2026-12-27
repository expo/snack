import { BuildLimitError } from '@snack-bundler/shared';

export type VfsLimits = {
  /** Maximum total uncompressed bytes across the entire VFS (default: 250 MiB). */
  maxTotalBytes: number;
  /** Maximum total files across the entire VFS (default: 150,000). */
  maxTotalFiles: number;
};

const DEFAULT_VFS_LIMITS: VfsLimits = {
  maxTotalBytes: 250 * 1024 * 1024,
  maxTotalFiles: 150_000,
};

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

/**
 * Normalize a virtual POSIX path (`/...`) and reject path traversal, NUL bytes,
 * or backslashes. Pure string manipulation — never touches the host OS filesystem.
 */
export function normalizeVirtualPath(rawPath: string): string {
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new Error(`Invalid virtual path: ${JSON.stringify(rawPath)}`);
  }

  const rawParts = rawPath.split('/');
  const resolved: string[] = [];

  for (const part of rawParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length === 0) {
        throw new Error(`Virtual path escapes root: ${JSON.stringify(rawPath)}`);
      }
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }

  return '/' + resolved.join('/');
}

export function dirnameVirtual(filePath: string): string {
  const normalized = normalizeVirtualPath(filePath);
  const idx = normalized.lastIndexOf('/');
  return idx <= 0 ? '/' : normalized.slice(0, idx);
}

export function basenameVirtual(filePath: string): string {
  const normalized = normalizeVirtualPath(filePath);
  const idx = normalized.lastIndexOf('/');
  return normalized.slice(idx + 1);
}

export function joinVirtual(...parts: string[]): string {
  return normalizeVirtualPath(parts.join('/'));
}

export function relativeVirtual(fromDir: string, toPath: string): string {
  const from = normalizeVirtualPath(fromDir);
  const to = normalizeVirtualPath(toPath);
  if (from === to) return '';
  const prefix = from === '/' ? '/' : `${from}/`;
  if (!to.startsWith(prefix)) {
    throw new Error(`Path "${to}" is outside base directory "${from}"`);
  }
  return to.slice(prefix.length);
}

/**
 * Pure in-memory virtual filesystem storing unpacked npm package files as raw
 * bytes, with an O(1) directory listing index for extension & asset probing.
 *
 * Security invariant: zero `node:fs` calls; impossible to read or write host disk.
 */
export class VfsStore {
  private readonly files = new Map<string, Uint8Array>();
  private readonly dirs = new Map<string, Set<string>>();
  private readonly jsonCache = new Map<string, unknown>();
  private totalBytes = 0;
  private readonly limits: VfsLimits;

  constructor(limits: Partial<VfsLimits> = {}) {
    this.limits = { ...DEFAULT_VFS_LIMITS, ...limits };
  }

  get sizeBytes(): number {
    return this.totalBytes;
  }

  get fileCount(): number {
    return this.files.size;
  }

  writeFile(virtualPath: string, data: Uint8Array): void {
    const normalized = normalizeVirtualPath(virtualPath);
    const existing = this.files.get(normalized);
    const nextTotalBytes = this.totalBytes - (existing?.byteLength ?? 0) + data.byteLength;

    if (nextTotalBytes > this.limits.maxTotalBytes) {
      throw new BuildLimitError(
        `Virtual filesystem exceeded the ${Math.round(this.limits.maxTotalBytes / (1024 * 1024))} MiB memory limit.`,
      );
    }
    if (!existing && this.files.size + 1 > this.limits.maxTotalFiles) {
      throw new BuildLimitError(
        `Virtual filesystem exceeded the ${this.limits.maxTotalFiles} file limit.`,
      );
    }

    this.files.set(normalized, data);
    this.totalBytes = nextTotalBytes;
    this.jsonCache.delete(normalized);

    // Index parent directory chain
    const parts = normalized.slice(1).split('/');
    let currentDir = '/';
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i]!;
      let entries = this.dirs.get(currentDir);
      if (!entries) {
        entries = new Set<string>();
        this.dirs.set(currentDir, entries);
      }
      entries.add(entry);
      if (i < parts.length - 1) {
        currentDir = currentDir === '/' ? `/${entry}` : `${currentDir}/${entry}`;
      }
    }
  }

  writeText(virtualPath: string, content: string): void {
    this.writeFile(virtualPath, textEncoder.encode(content));
  }

  hasFile(virtualPath: string): boolean {
    try {
      return this.files.has(normalizeVirtualPath(virtualPath));
    } catch {
      return false;
    }
  }

  hasDir(virtualDir: string): boolean {
    try {
      return this.dirs.has(normalizeVirtualPath(virtualDir));
    } catch {
      return false;
    }
  }

  readFile(virtualPath: string): Uint8Array | undefined {
    try {
      return this.files.get(normalizeVirtualPath(virtualPath));
    } catch {
      return undefined;
    }
  }

  readText(virtualPath: string): string | undefined {
    const buf = this.readFile(virtualPath);
    return buf ? textDecoder.decode(buf) : undefined;
  }

  readJson<T = Record<string, unknown>>(virtualPath: string): T | undefined {
    const normalized = normalizeVirtualPath(virtualPath);
    if (this.jsonCache.has(normalized)) {
      return this.jsonCache.get(normalized) as T;
    }
    const text = this.readText(normalized);
    if (text === undefined) return undefined;
    try {
      const parsed = JSON.parse(text) as T;
      this.jsonCache.set(normalized, parsed);
      return parsed;
    } catch {
      return undefined;
    }
  }

  readdir(virtualDir: string): string[] {
    try {
      const entries = this.dirs.get(normalizeVirtualPath(virtualDir));
      return entries ? Array.from(entries) : [];
    } catch {
      return [];
    }
  }
}
