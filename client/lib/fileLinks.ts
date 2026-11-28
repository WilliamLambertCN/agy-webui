import type { FilePreviewRequest } from '@shared/protocol';

/**
 * Parses `file://` markdown links such as:
 * - file:///D:/Projects/demo/app.ts#L10-L25
 * - file:///D:/Projects/demo/app.ts#L10
 * - file:///Users/alice/repo/main.py
 * Returns null if the href is not a file:// URI.
 */
export function parseFileLinkHref(href: string | undefined): FilePreviewRequest | null {
  if (!href || !/^file:\/\//i.test(href.trim())) return null;

  const trimmed = href.trim();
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

  let startLine: number | undefined;
  let endLine: number | undefined;
  const lineMatch = fragment.match(/^L?(\d+)(?:-L?(\d+))?$/i);
  if (lineMatch) {
    startLine = Number(lineMatch[1]);
    endLine = lineMatch[2] ? Number(lineMatch[2]) : startLine;
    if (!Number.isInteger(startLine) || startLine < 1) startLine = undefined;
    if (!Number.isInteger(endLine) || (endLine !== undefined && endLine < (startLine ?? 1))) {
      endLine = startLine;
    }
  }

  return { path: rawPath, startLine, endLine };
}
