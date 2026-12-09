import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeWorkspacePath } from './config.js';

export interface CliPermissionRules {
  allow: string[];
  deny: string[];
  ask: string[];
}

export interface PermissionToolContext {
  sessionCwd: string;
  toolName?: string;
  kind?: string;
  title?: string;
  rawInput?: unknown;
  locations?: Array<{ path: string; line?: number }>;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export interface PermissionDecision {
  action: 'allow' | 'deny' | 'ask';
  matchedRule?: string;
  reason: string;
}

type ToolCategory = 'read_file' | 'write_file' | 'command';

interface ResolvedPathEntry {
  lexical: string;
  real?: string;
  unresolvableSymlink?: boolean;
}

type ClassifiedTool =
  | { category: 'command'; commandLine: string; commandCwd?: string; unresolvableCwdSymlink?: boolean }
  | { category: 'read_file' | 'write_file'; paths: ResolvedPathEntry[] }
  | { category: 'unknown' };

interface ParsedRule {
  category: ToolCategory | 'other';
  pattern: string;
  raw: string;
  regex?: RegExp;
  parseError?: string;
}

const READ_TOOL_NAMES = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'read']);
// Note: `apply_patch`, `delete`, and `move` are intentionally excluded from auto-allow
// so multi-file patch payloads or destructive file operations always require manual approval.
const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write',
  'edit',
]);
const COMMAND_TOOL_NAMES = new Set(['command', 'run_command', 'bash', 'shell']);

export function extractCliPermissionRules(settings: Record<string, unknown>): CliPermissionRules {
  const perms =
    settings.permissions && typeof settings.permissions === 'object'
      ? (settings.permissions as { allow?: unknown; deny?: unknown; ask?: unknown })
      : {};
  const toStrArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  return {
    allow: toStrArray(perms.allow),
    deny: toStrArray(perms.deny),
    ask: toStrArray(perms.ask),
  };
}

export function mapApprovalModeToAcpModeId(approvalMode: unknown): string | null {
  if (typeof approvalMode !== 'string') return null;
  const lower = approvalMode.trim().toLowerCase();
  if (lower === 'auto') return 'auto';
  if (lower === 'auto-edit' || lower === 'accept-edits') return 'accept-edits';
  if (lower === 'plan') return 'plan';
  return null;
}

/**
 * Compiles a Go/RE2-style regex string (supporting leading inline flags such as `(?is)` or `(?s)`)
 * into a JavaScript RegExp. Returns null if the pattern uses Go/RE2 constructs that JS RegExp
 * would silently misinterpret (e.g. `\A`, `\z`, `\Z`, `\Q`, `\E`, `\p`, `\P`, mid-pattern inline flags, POSIX classes)
 * or fails to compile, triggering fail-closed fallback.
 */
export function compileGoStyleRegex(pattern: string): RegExp | null {
  let body = pattern;
  let flags = '';
  const leadingFlags = body.match(/^\(\?([ims]+)\)/);
  if (leadingFlags) {
    flags = Array.from(new Set(leadingFlags[1].split(''))).join('');
    body = body.slice(leadingFlags[0].length);
  }

  // Reject Go/RE2 constructs that JS RegExp either rejects or silently misinterprets
  if (/(^|[^\\])(\\\\)*\\[AzZQEpP]/.test(body)) return null;
  if (/\(\?[a-zA-Z-]+[:)]/.test(body)) return null;
  if (/\[:[a-z]+:\]/.test(body)) return null;

  try {
    return new RegExp(body, flags);
  } catch {
    return null;
  }
}

function escapeRegExpChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(glob: string, caseInsensitive: boolean, starMatchesSlash: boolean): RegExp {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += starMatchesSlash ? '.*' : '[^/]*';
      }
    } else if (ch === '?') {
      out += starMatchesSlash ? '.' : '[^/]';
    } else {
      out += escapeRegExpChar(ch);
    }
  }
  out += '$';
  return new RegExp(out, caseInsensitive ? 'is' : 's');
}

function normalizeRuleToolCategory(rawTool: string): ToolCategory | 'other' {
  const lower = rawTool.trim().toLowerCase();
  if (READ_TOOL_NAMES.has(lower)) return 'read_file';
  if (WRITE_TOOL_NAMES.has(lower)) return 'write_file';
  if (COMMAND_TOOL_NAMES.has(lower)) return 'command';
  return 'other';
}

export function parseCliPermissionRule(rawRule: string): ParsedRule {
  const trimmed = rawRule.trim();
  const parenMatch = trimmed.match(/^([a-zA-Z0-9_-]+)\(([\s\S]*)\)$/);
  if (!parenMatch) {
    if (/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
      return {
        category: normalizeRuleToolCategory(trimmed),
        pattern: '*',
        raw: trimmed,
      };
    }
    return {
      category: 'other',
      pattern: '',
      raw: trimmed,
      parseError: `Unparseable permission rule syntax: ${trimmed}`,
    };
  }

  const category = normalizeRuleToolCategory(parenMatch[1]);
  const pattern = parenMatch[2].trim();
  if (!pattern) {
    return {
      category,
      pattern: '',
      raw: trimmed,
      parseError: `Empty pattern in permission rule: ${trimmed}`,
    };
  }

  if (pattern.startsWith('regex:')) {
    if (category !== 'command') {
      return {
        category,
        pattern,
        raw: trimmed,
        parseError: `Unsupported regex pattern for ${category} rule: ${trimmed}`,
      };
    }
    const re = compileGoStyleRegex(pattern.slice('regex:'.length));
    if (!re) {
      return {
        category,
        pattern,
        raw: trimmed,
        parseError: `Failed to compile command regex rule: ${trimmed}`,
      };
    }
    return { category, pattern, raw: trimmed, regex: re };
  }

  return { category, pattern, raw: trimmed };
}

interface RealPathResolution {
  path?: string;
  unresolvableSymlink?: boolean;
}

/**
 * Resolves the canonical filesystem path including symlinks, explicitly handling **dangling symlinks**
 * (links whose target file or directory does not exist yet) via `lstatSync` + `readlinkSync`.
 * Returns `{ unresolvableSymlink: true }` on symlink loops or unreadable links so callers fail closed.
 */
function resolveRealPathBestEffort(targetPath: string, platform: NodeJS.Platform): RealPathResolution {
  // Only query the live filesystem when evaluating paths for the current host OS
  if (platform !== process.platform) return {};

  let currentTarget = targetPath;
  for (let hops = 0; hops < 16; hops++) {
    try {
      return { path: fs.realpathSync(currentTarget) };
    } catch {
      // Target or an intermediate path component does not exist yet or is a dangling symlink.
    }

    const trailing: string[] = [];
    let curr = currentTarget;
    let redirected = false;
    let hitRoot = false;
    for (let depth = 0; depth < 32; depth++) {
      let lstat: fs.Stats | null = null;
      try {
        lstat = fs.lstatSync(curr);
      } catch {
        // Component does not exist yet
      }

      if (lstat) {
        if (lstat.isSymbolicLink()) {
          try {
            const linkTarget = fs.readlinkSync(curr);
            const rawDir = path.dirname(curr);
            let resolvedBaseDir = rawDir;
            try {
              resolvedBaseDir = fs.realpathSync(rawDir);
            } catch {
              // Keep lexical parent if parent directory itself cannot be realpathed yet
            }
            const resolvedDest = path.resolve(resolvedBaseDir, linkTarget);
            currentTarget = trailing.length > 0 ? path.join(resolvedDest, ...trailing) : resolvedDest;
            redirected = true;
            break;
          } catch {
            return { unresolvableSymlink: true };
          }
        }
        try {
          const realAncestor = fs.realpathSync(curr);
          return { path: trailing.length > 0 ? path.join(realAncestor, ...trailing) : realAncestor };
        } catch {
          return { unresolvableSymlink: true };
        }
      }

      const parent = path.dirname(curr);
      if (parent === curr) {
        hitRoot = true;
        break;
      }
      trailing.unshift(path.basename(curr));
      curr = parent;
    }

    if (!redirected) {
      // Exceeding 32 missing path components without reaching an existing ancestor fails closed
      return hitRoot ? {} : { unresolvableSymlink: true };
    }
  }

  // Exceeded symlink hop limit (likely a symlink cycle) -> fail closed
  return { unresolvableSymlink: true };
}

function isOutsideCwdPath(normalizedCwd: string, normalizedTarget: string, platform: NodeJS.Platform): boolean {
  if (!normalizedCwd) return true; // Fail-closed: cannot verify workspace containment
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const rel = pathImpl.relative(normalizedCwd, normalizedTarget).replace(/\\/g, '/');
  return rel === '..' || rel.startsWith('../') || pathImpl.isAbsolute(rel);
}

function extractPathsFromTool(ctx: PermissionToolContext, platform: NodeJS.Platform): ResolvedPathEntry[] {
  const candidates: string[] = [];
  const rawInput = ctx.rawInput;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const obj = rawInput as Record<string, unknown>;
    const pathKeys = [
      'Path',
      'AbsolutePath',
      'TargetFile',
      'DestinationPath',
      'SourcePath',
      'path',
      'filePath',
      'file_path',
      'target_file',
    ];
    for (const key of pathKeys) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) {
        candidates.push(val.trim());
      }
    }
  }
  if (Array.isArray(ctx.locations)) {
    for (const loc of ctx.locations) {
      if (loc && typeof loc.path === 'string' && loc.path.trim()) {
        candidates.push(loc.path.trim());
      }
    }
  }

  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const baseCwd = ctx.sessionCwd ? toNativePathForPlatform(ctx.sessionCwd, platform) : '';

  const seen = new Set<string>();
  const entries: ResolvedPathEntry[] = [];
  for (const raw of candidates) {
    let cleaned = raw;
    if (platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(cleaned)) {
      cleaned = cleaned.slice(1);
    }
    const isAbs = pathImpl.isAbsolute(cleaned);
    const resolved = !isAbs && baseCwd ? pathImpl.resolve(baseCwd, cleaned) : pathImpl.resolve(cleaned);
    const lexical = normalizeWorkspacePath(resolved, platform);
    if (!lexical) continue;

    // Resolve real filesystem path (following symlinks, including dangling symlinks) so `safe.txt -> .env`
    // or escaping symlinks cannot bypass deny/ask, while keeping lexical and real paths paired so
    // symlinked workspace roots don't false-positive on `../*`.
    const realResolution = resolveRealPathBestEffort(resolved, platform);
    const real = realResolution.path ? normalizeWorkspacePath(realResolution.path, platform) || undefined : undefined;
    const dedupeKey = `${lexical}\0${real || ''}\0${realResolution.unresolvableSymlink ? '1' : '0'}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    entries.push({ lexical, real, unresolvableSymlink: realResolution.unresolvableSymlink });
  }
  return entries;
}

function toNativePathForPlatform(raw: string, platform: NodeJS.Platform): string {
  let cleaned = raw.trim();
  if (platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  return platform === 'win32' ? path.win32.resolve(cleaned) : path.posix.resolve(cleaned);
}

/**
 * Extracts explicit command text strictly from structured `rawInput` fields.
 * Never falls back to display `ctx.title`, ensuring summary titles cannot bypass deny/ask regexes.
 */
function extractCommandLine(ctx: PermissionToolContext): string {
  const rawInput = ctx.rawInput;
  if (typeof rawInput === 'string' && rawInput.trim()) {
    return rawInput.trim();
  }
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const obj = rawInput as Record<string, unknown>;
    for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) {
        return obj[key].trim();
      }
    }
  }
  return '';
}

function extractCommandCwd(
  ctx: PermissionToolContext,
  platform: NodeJS.Platform
): { cwd?: string; unresolvableSymlink?: boolean } {
  const rawInput = ctx.rawInput;
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return {};
  const obj = rawInput as Record<string, unknown>;
  let rawCwd = '';
  for (const key of ['Cwd', 'cwd', 'workingDirectory', 'working_directory', 'workdir']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      rawCwd = val.trim();
      break;
    }
  }
  if (!rawCwd) return {};
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const baseCwd = ctx.sessionCwd ? toNativePathForPlatform(ctx.sessionCwd, platform) : '';
  let cleaned = rawCwd;
  if (platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  const resolved = !pathImpl.isAbsolute(cleaned) && baseCwd ? pathImpl.resolve(baseCwd, cleaned) : pathImpl.resolve(cleaned);
  const realRes = resolveRealPathBestEffort(resolved, platform);
  if (realRes.unresolvableSymlink) {
    return { unresolvableSymlink: true };
  }
  return { cwd: normalizeWorkspacePath(realRes.path || resolved, platform) };
}

function classifyToolCall(ctx: PermissionToolContext, platform: NodeJS.Platform): ClassifiedTool {
  const nameLower = (ctx.toolName || '').trim().toLowerCase();
  const kindLower = (ctx.kind || '').trim().toLowerCase();

  // Destructive or multi-file patch tools always require manual confirmation
  if (kindLower === 'delete' || kindLower === 'move' || nameLower === 'apply_patch') {
    return { category: 'unknown' };
  }

  if (kindLower === 'execute' || COMMAND_TOOL_NAMES.has(nameLower)) {
    const commandLine = extractCommandLine(ctx);
    if (!commandLine) return { category: 'unknown' };
    const cwdRes = extractCommandCwd(ctx, platform);
    return {
      category: 'command',
      commandLine,
      commandCwd: cwdRes.cwd,
      unresolvableCwdSymlink: cwdRes.unresolvableSymlink,
    };
  }

  if (kindLower === 'edit' || WRITE_TOOL_NAMES.has(nameLower)) {
    const paths = extractPathsFromTool(ctx, platform);
    if (paths.length === 0) return { category: 'unknown' };
    return { category: 'write_file', paths };
  }

  if (kindLower === 'read' || READ_TOOL_NAMES.has(nameLower)) {
    const paths = extractPathsFromTool(ctx, platform);
    if (paths.length === 0) return { category: 'unknown' };
    return { category: 'read_file', paths };
  }

  return { category: 'unknown' };
}

function matchFilePattern(
  normalizedFilePath: string,
  normalizedCwd: string,
  pattern: string,
  platform: NodeJS.Platform,
  homeDir: string,
  isAllowRule = false
): boolean {
  const trimmed = pattern.trim().replace(/\\/g, '/');
  if (trimmed === '*' || trimmed === '**' || trimmed === '**/*') {
    return true;
  }

  const caseInsensitive = platform === 'win32';
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  // Check whether target escapes the active session workspace (`../*`, `../**`, `..`)
  if (trimmed === '../*' || trimmed === '../**' || trimmed === '..') {
    return isOutsideCwdPath(normalizedCwd, normalizedFilePath, platform);
  }

  // Home-directory anchored patterns (e.g. `~/.ssh/*`, `~/.aws/*`, `~/.gemini/*`)
  if (trimmed.startsWith('~/') || trimmed === '~') {
    const normHome = normalizeWorkspacePath(homeDir, platform);
    const expanded = trimmed === '~' ? normHome : `${normHome}/${trimmed.slice(2)}`;
    const re = globToRegExp(expanded, caseInsensitive, !isAllowRule);
    return re.test(normalizedFilePath);
  }

  // Bare filename glob (no path separator), e.g. `*.env*`, `*local.properties`, `*.key`
  if (!trimmed.includes('/')) {
    const baseName = normalizedFilePath.split('/').pop() || normalizedFilePath;
    const re = globToRegExp(trimmed, caseInsensitive, false);
    return re.test(baseName);
  }

  // Relative or absolute path glob: allow rules restrict single `*` to one directory level (`**` recurses),
  // whereas deny/ask rules match conservatively across slashes.
  const re = globToRegExp(trimmed, caseInsensitive, !isAllowRule);
  if (re.test(normalizedFilePath)) return true;

  if (normalizedCwd) {
    const rel = pathImpl.relative(normalizedCwd, normalizedFilePath).replace(/\\/g, '/');
    if (re.test(rel)) return true;
  }
  return false;
}

function matchCommandPattern(commandLine: string, rule: ParsedRule, platform: NodeJS.Platform): boolean {
  if (rule.pattern === '*') return true;
  if (rule.regex) return rule.regex.test(commandLine);
  const re = globToRegExp(rule.pattern, platform === 'win32', true);
  return re.test(commandLine);
}

function matchPathEntryAgainstPattern(
  entry: ResolvedPathEntry,
  lexicalCwd: string,
  realCwd: string,
  pattern: string,
  platform: NodeJS.Platform,
  homeDir: string,
  isAllowRule: boolean
): boolean {
  const trimmed = pattern.trim().replace(/\\/g, '/');

  // For `../*` containment checks, always compare real path against realCwd when available
  // (preventing false positives when the workspace root itself is accessed via a symlink/Junction,
  // while still catching any symlink inside the workspace whose real target escapes realCwd).
  if (trimmed === '../*' || trimmed === '../**' || trimmed === '..') {
    return entry.real
      ? isOutsideCwdPath(realCwd, entry.real, platform)
      : isOutsideCwdPath(lexicalCwd, entry.lexical, platform);
  }

  if (isAllowRule) {
    // Allow rules validate the canonical target path (real path when available, otherwise lexical)
    return entry.real
      ? matchFilePattern(entry.real, realCwd, pattern, platform, homeDir, true)
      : matchFilePattern(entry.lexical, lexicalCwd, pattern, platform, homeDir, true);
  }

  // Deny/ask rules trigger if EITHER the lexical path OR the resolved symlink target matches
  if (matchFilePattern(entry.lexical, lexicalCwd, pattern, platform, homeDir, false)) return true;
  if (entry.real && entry.real !== entry.lexical) {
    return matchFilePattern(entry.real, realCwd, pattern, platform, homeDir, false);
  }
  return false;
}

function doesRuleMatchTool(
  rule: ParsedRule,
  tool: Exclude<ClassifiedTool, { category: 'unknown' }>,
  lexicalCwd: string,
  realCwd: string,
  platform: NodeJS.Platform,
  homeDir: string,
  requireAllPaths: boolean
): boolean {
  if (rule.category !== tool.category) return false;
  if (tool.category === 'command') {
    return matchCommandPattern(tool.commandLine, rule, platform);
  }
  if (requireAllPaths) {
    return tool.paths.every((entry) =>
      matchPathEntryAgainstPattern(entry, lexicalCwd, realCwd, rule.pattern, platform, homeDir, true)
    );
  }
  return tool.paths.some((entry) =>
    matchPathEntryAgainstPattern(entry, lexicalCwd, realCwd, rule.pattern, platform, homeDir, false)
  );
}

/**
 * Evaluates a `session/request_permission` tool call against Antigravity CLI `settings.json` rules.
 *
 * Security invariants:
 * 1. Strict precedence: `deny` > `ask` > `allow` > default `ask`.
 * 2. Fail-closed: any unparseable `deny`/`ask` rule, unclassified tool, missing target,
 *    symlink escape, or out-of-workspace command Cwd falls back to `ask` (manual user confirmation).
 */
export function evaluateCliPermission(
  ctx: PermissionToolContext,
  rules: CliPermissionRules
): PermissionDecision {
  if (rules.allow.length === 0 && rules.deny.length === 0 && rules.ask.length === 0) {
    return { action: 'ask', reason: 'No CLI permission rules configured' };
  }

  const platform = ctx.platform || process.platform;
  const homeDir = ctx.homeDir || os.homedir();
  const nativeCwd = ctx.sessionCwd ? toNativePathForPlatform(ctx.sessionCwd, platform) : '';
  const lexicalCwd = nativeCwd ? normalizeWorkspacePath(nativeCwd, platform) : '';
  const cwdRealRes = nativeCwd ? resolveRealPathBestEffort(nativeCwd, platform) : {};
  if (cwdRealRes.unresolvableSymlink) {
    return { action: 'ask', reason: 'Session workspace contains unresolvable symlink; manual approval required' };
  }
  const resolvedRealCwd = nativeCwd ? cwdRealRes.path || nativeCwd : '';
  const realCwd = resolvedRealCwd ? normalizeWorkspacePath(resolvedRealCwd, platform) : '';

  const tool = classifyToolCall(ctx, platform);
  if (tool.category === 'unknown') {
    return { action: 'ask', reason: 'Unclassified tool call requires manual approval' };
  }

  // 1. Evaluate ALL DENY rules first so an earlier unparseable rule can never shadow a later explicit deny.
  let denyParseError: { rule: string; reason: string } | null = null;
  for (const raw of rules.deny) {
    const parsed = parseCliPermissionRule(raw);
    if (parsed.parseError) {
      if (!denyParseError) {
        denyParseError = { rule: raw, reason: parsed.parseError };
      }
      continue;
    }
    if (doesRuleMatchTool(parsed, tool, lexicalCwd, realCwd, platform, homeDir, false)) {
      return { action: 'deny', matchedRule: raw, reason: `Matched deny rule: ${raw}` };
    }
  }
  if (denyParseError) {
    return {
      action: 'ask',
      matchedRule: denyParseError.rule,
      reason: `Unparseable deny rule disables auto-allow (${denyParseError.reason})`,
    };
  }

  // Fail closed when target path or command working directory involves an unresolvable symlink / cycle
  if (
    (tool.category === 'read_file' || tool.category === 'write_file') &&
    tool.paths.some((p) => p.unresolvableSymlink)
  ) {
    return { action: 'ask', reason: 'Target path contains unresolvable symlink; manual approval required' };
  }
  if (tool.category === 'command' && tool.unresolvableCwdSymlink) {
    return { action: 'ask', reason: 'Command working directory contains unresolvable symlink; manual approval required' };
  }

  // Commands targeting a working directory outside the active workspace always require manual approval
  if (tool.category === 'command' && tool.commandCwd && isOutsideCwdPath(realCwd, tool.commandCwd, platform)) {
    return { action: 'ask', reason: `Command working directory escapes workspace: ${tool.commandCwd}` };
  }

  // 2. Evaluate ASK rules second (scan all valid ask rules before falling back on parse errors)
  let askParseError: { rule: string; reason: string } | null = null;
  for (const raw of rules.ask) {
    const parsed = parseCliPermissionRule(raw);
    if (parsed.parseError) {
      if (!askParseError) {
        askParseError = { rule: raw, reason: parsed.parseError };
      }
      continue;
    }
    if (doesRuleMatchTool(parsed, tool, lexicalCwd, realCwd, platform, homeDir, false)) {
      return { action: 'ask', matchedRule: raw, reason: `Matched ask rule: ${raw}` };
    }
  }
  if (askParseError) {
    return {
      action: 'ask',
      matchedRule: askParseError.rule,
      reason: `Unparseable ask rule disables auto-allow (${askParseError.reason})`,
    };
  }

  // 3. Evaluate ALLOW rules last (only valid rules may auto-allow; multi-path tools require all paths allowed)
  for (const raw of rules.allow) {
    const parsed = parseCliPermissionRule(raw);
    if (parsed.parseError) continue;
    if (doesRuleMatchTool(parsed, tool, lexicalCwd, realCwd, platform, homeDir, true)) {
      return { action: 'allow', matchedRule: raw, reason: `Matched allow rule: ${raw}` };
    }
  }

  return { action: 'ask', reason: 'No matching allow rule; manual approval required' };
}
