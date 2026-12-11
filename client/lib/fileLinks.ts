import type { FilePreviewRequest } from '@shared/protocol';

function parseLineFragment(fragment: string): { startLine?: number; endLine?: number } {
  const lineMatch = fragment.match(/^L?(\d+)(?:-L?(\d+))?$/i);
  if (!lineMatch) return {};
  let startLine: number | undefined = Number(lineMatch[1]);
  let endLine: number | undefined = lineMatch[2] ? Number(lineMatch[2]) : startLine;
  if (!Number.isInteger(startLine) || startLine < 1) startLine = undefined;
  if (!Number.isInteger(endLine) || (endLine !== undefined && endLine < (startLine ?? 1))) {
    endLine = startLine;
  }
  return { startLine, endLine };
}

function resolveRelativePathAgainstFile(baseFilePath: string, relativePath: string): string | null {
  const normBase = normalizePathForCompare(baseFilePath);
  const winRootMatch = normBase.match(/^([A-Za-z]:\/)/);
  let rootPrefix: string;
  let baseRest: string;
  if (winRootMatch) {
    rootPrefix = winRootMatch[1];
    baseRest = normBase.slice(rootPrefix.length);
  } else if (normBase.startsWith('/')) {
    rootPrefix = '/';
    baseRest = normBase.slice(1);
  } else {
    // Base file path is not an absolute filesystem path (e.g. unsaved attachment)
    return null;
  }

  const baseSegments = baseRest.split('/').filter(Boolean);
  if (baseSegments.length === 0) return null;
  // Drop filename to get parent directory segments
  const dirSegments = baseSegments.slice(0, -1);

  for (const seg of relativePath.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (dirSegments.length > 0) dirSegments.pop();
      continue;
    }
    dirSegments.push(seg);
  }
  if (dirSegments.length === 0) return null;
  return `${rootPrefix}${dirSegments.join('/')}`;
}

/**
 * Parses `file://` markdown links (and, when `baseFilePath` is provided inside a file preview,
 * relative file links such as `../.env.example` or `./routes.ts#L10-L25`) into a `FilePreviewRequest`.
 * External URLs, pure `#anchor` links, directories (`./dir/`), and unsafe schemes return `null`.
 */
export function parseFileLinkHref(
  href: string | undefined,
  baseFilePath?: string
): FilePreviewRequest | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed) return null;

  if (/^file:\/\//i.test(trimmed)) {
    const hashIdx = trimmed.indexOf('#');
    const rawUri = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';

    let rawPath = rawUri.replace(/^file:\/\//i, '');
    // Handle file://localhost/D:/...
    if (rawPath.toLowerCase().startsWith('localhost/')) {
      rawPath = rawPath.slice('localhost'.length);
    }
    try {
      rawPath = decodeURIComponent(rawPath);
    } catch {
      // Keep undecoded path if percent sequence is invalid
    }

    // Convert Windows URI path `/D:/...` -> `D:/...`
    if (/^\/[A-Za-z]:[\\/]/.test(rawPath)) {
      rawPath = rawPath.slice(1);
    }

    if (!rawPath) return null;
    const { startLine, endLine } = parseLineFragment(fragment);
    return { path: rawPath, startLine, endLine };
  }

  if (!baseFilePath) return null;
  // Reject anchors, query-only links, absolute/protocol-relative paths, and any URI scheme
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('?') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return null;
  }

  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : '';
  const queryIdx = beforeHash.indexOf('?');
  let rawRel = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;

  try {
    rawRel = decodeURIComponent(rawRel);
  } catch {
    // Keep raw relative segment if invalid percent encoding
  }
  rawRel = rawRel.trim();
  if (!rawRel || rawRel.endsWith('/') || rawRel.endsWith('\\') || /(?:^|[\\/])\.\.?$/.test(rawRel)) {
    return null;
  }

  const resolvedPath = resolveRelativePathAgainstFile(baseFilePath, rawRel);
  if (!resolvedPath) return null;

  const { startLine, endLine } = parseLineFragment(fragment);
  return { path: resolvedPath, startLine, endLine };
}

const FILE_TOOL_NAME_RE =
  /^(read_file|edit_file|write_file|view_file|delete_file|replace_file_content|multi_replace_file_content|view_file_outline|view_code_item|list_dir|find_by_name|grep_search)$/i;
const SHELL_TOOL_NAME_RE = /^(run_command|bash|sh|shell|command|terminal|exec)$/i;
const FILE_TOOL_KINDS = new Set(['read', 'edit', 'write', 'delete', 'move']);

function normalizePathForCompare(raw: string): string {
  let cleaned = raw.trim().replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  if (cleaned.length > 1 && !/^[A-Za-z]:\/$/.test(cleaned)) {
    cleaned = cleaned.replace(/\/+$/, '');
  }
  return cleaned;
}

/**
 * Formats a file path relative to the current workspace `cwd` when inside `cwd`,
 * handling Windows backslashes, case-insensitivity, root `cwd` (`/` or `D:\`), and ACP's leading `/D:/...` quirk.
 * Paths outside `cwd` keep their full normalized path (with `/D:/` cleaned to `D:/`).
 */
export function toDisplayRelativePath(rawPath: string, cwd?: string): string {
  if (!rawPath) return '';
  const cleanPath = normalizePathForCompare(rawPath);
  if (!cwd) return cleanPath;
  const normCwd = normalizePathForCompare(cwd);
  if (!normCwd) return cleanPath;

  const isWin = /^[A-Za-z]:\//.test(normCwd);
  const cmpPath = isWin ? cleanPath.toLowerCase() : cleanPath;
  const cmpCwd = isWin ? normCwd.toLowerCase() : normCwd;

  if (cmpPath === cmpCwd) return '.';
  const cmpPrefix = cmpCwd.endsWith('/') ? cmpCwd : `${cmpCwd}/`;
  if (cmpPath.startsWith(cmpPrefix)) {
    return cleanPath.slice(cmpPrefix.length);
  }
  return cleanPath;
}

/**
 * Shortens file-operation ToolCard titles by stripping redundant leading `File ` prefixes
 * and converting paths inside the active workspace `cwd` into compact relative paths.
 * Shell/execute tools and regex escapes inside search titles are preserved untouched.
 */
export function formatToolCardTitle(
  title: string,
  cwd?: string,
  toolName?: string,
  toolKind?: string
): string {
  if (!title) return '';
  const kindLower = (toolKind || '').toLowerCase();
  // Never alter shell/command tool titles (e.g. UNIX `file /path/to/bin`)
  if (kindLower === 'execute' || (toolName && SHELL_TOOL_NAME_RE.test(toolName))) {
    return title;
  }

  const trimmed = title.trim();
  const hasFilePrefix = /^File\s+(?=\/|[A-Za-z]:[\\/])/.test(trimmed);
  const isFileTool =
    hasFilePrefix ||
    Boolean(kindLower && FILE_TOOL_KINDS.has(kindLower)) ||
    Boolean(toolName && FILE_TOOL_NAME_RE.test(toolName));
  if (!isFileTool) return title;

  const text = hasFilePrefix ? trimmed.replace(/^File\s+/, '') : trimmed;
  const normCwd = cwd ? normalizePathForCompare(cwd) : '';
  if (!normCwd) {
    return text.replace(/(^|[\s"'`([{:;,])\/([A-Za-z]:[\\/])/g, '$1$2');
  }

  // Exact match to workspace root itself (e.g. list_dir on project root)
  if (toDisplayRelativePath(text, normCwd) === '.') {
    return '.';
  }

  const isWin = /^[A-Za-z]:\//.test(normCwd);
  const cmpCwd = isWin ? normCwd.toLowerCase() : normCwd;
  const needle = cmpCwd.endsWith('/') ? cmpCwd : `${cmpCwd}/`;
  const slashText = text.replace(/\\/g, '/');
  const cmpText = isWin ? slashText.toLowerCase() : slashText;

  let result = '';
  let cursor = 0;
  while (cursor < text.length) {
    const idx = cmpText.indexOf(needle, cursor);
    if (idx === -1) {
      result += text.slice(cursor);
      break;
    }
    const prevChar = idx > 0 ? slashText[idx - 1] : '';
    let cutStart = idx;
    if (isWin && prevChar === '/') {
      const beforeSlash = idx > 1 ? slashText[idx - 2] : '';
      if (idx === 1 || /[\s"'`([{:;,]/.test(beforeSlash)) {
        cutStart = idx - 1;
      } else {
        result += text.slice(cursor, idx + 1);
        cursor = idx + 1;
        continue;
      }
    } else if (idx > 0 && !/[\s"'`([{:;,]/.test(prevChar)) {
      result += text.slice(cursor, idx + 1);
      cursor = idx + 1;
      continue;
    }

    result += text.slice(cursor, cutStart);
    const relStart = idx + needle.length;
    // Normalize backslashes ONLY within the matched relative path token, leaving regexes (e.g. \d+\.ts) untouched
    let relEnd = relStart;
    while (relEnd < text.length && !/[\s"'`)\]}:;,]/.test(text[relEnd])) {
      relEnd += 1;
    }
    result += text.slice(relStart, relEnd).replace(/\\/g, '/');
    cursor = relEnd;
  }

  return result.replace(/(^|[\s"'`([{:;,])\/([A-Za-z]:[\\/])/g, '$1$2');
}

const IMAGE_MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|avif)$/i;
const VIDEO_MEDIA_EXT_RE = /\.(mp4|m4v|webm|mov|ogv)$/i;

export function parseImageLinkHref(
  href: string | undefined,
  baseFilePath?: string,
  cwd?: string
): FilePreviewRequest | null {
  const file = parseFileLinkHref(href, baseFilePath);
  if (file) return IMAGE_MEDIA_EXT_RE.test(file.path) ? { ...file, cwd } : null;
  if (!href || !cwd) return null;

  const rawPath = href.trim().split(/[?#]/, 1)[0];
  let imagePath = rawPath;
  try {
    imagePath = decodeURIComponent(rawPath);
  } catch {
    // A literal percent sign in a local path is valid.
  }
  if (!IMAGE_MEDIA_EXT_RE.test(imagePath) || /^[\\/]{2}/.test(imagePath)) return null;
  if (/^[A-Za-z][\w+.-]*:/.test(imagePath) && !/^[A-Za-z]:[\\/]/.test(imagePath)) return null;
  return { path: imagePath, cwd };
}

export function getMediaKindFromPath(filePath?: string | null): 'image' | 'video' | null {
  if (!filePath || typeof filePath !== 'string') return null;
  const cleaned = filePath.split(/[?#]/)[0].trim();
  if (IMAGE_MEDIA_EXT_RE.test(cleaned)) return 'image';
  if (VIDEO_MEDIA_EXT_RE.test(cleaned)) return 'video';
  return null;
}
