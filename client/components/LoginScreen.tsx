import React, { useState } from 'react';
import { Eye, EyeOff, KeyRound, Palette, X } from 'lucide-react';
import { OKW_THEMES, type OkwThemeId } from '../lib/theme';
import { OkwHexMark } from './OkwHexMark';

const GITHUB_REPO_URL = 'https://github.com/WilliamLambertCN/agy-webui';

function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.1 11.1 0 0 1 5.8 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14 0 1.54-.01 2.79-.01 3.17 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

interface LoginScreenProps {
  onLogin: (token: string) => Promise<void>;
  theme: OkwThemeId;
  onOpenThemePicker: () => void;
  notice?: string | null;
  onDismissNotice?: () => void;
}

export function LoginScreen({ onLogin, theme, onOpenThemePicker, notice, onDismissNotice }: LoginScreenProps) {
  const [token, setToken] = useState('');
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentTheme = OKW_THEMES.find((t) => t.id === theme) ?? OKW_THEMES[OKW_THEMES.length - 1];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setLoading(true);
    setError(null);
    try {
      await onLogin(token.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="okw-app-shell flex h-full w-full flex-col items-center overflow-y-auto px-4 py-6">
      <div className="my-auto w-full max-w-md space-y-4">
        <div className="okw-dialog w-full rounded-2xl border p-6 shadow-2xl sm:p-8">
          <div className="mb-6 flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[var(--color-line-strong,rgba(148,163,184,0.25))] bg-[var(--okw-surface,rgba(99,102,241,0.08))]">
                <OkwHexMark className="h-6 w-6" />
              </div>
              <div className="min-w-0">
                <h1 className="text-lg font-semibold tracking-wider uppercase">
                  AGY WEBUI
                </h1>
                <p className="text-xs opacity-60">
                  Official ACP Bridge · 本地远程控制台
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenThemePicker}
              className="okw-pill inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1.5 text-xs transition"
              title={`当前主题：${currentTheme.label}`}
              aria-label="切换氛围主题"
            >
              <Palette className="h-3.5 w-3.5 text-[var(--okw-accent,#6366f1)]" />
              <span className="hidden sm:inline">{currentTheme.shortLabel}</span>
            </button>
          </div>

          {notice && (
            <div className="mb-4 flex items-start justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              <span className="leading-relaxed">{notice}</span>
              {onDismissNotice && (
                <button
                  type="button"
                  onClick={onDismissNotice}
                  className="shrink-0 rounded p-0.5 hover:bg-amber-500/20"
                  aria-label="关闭提示"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="auth-token" className="mb-1.5 block text-sm font-medium opacity-85">
                访问口令（Auth Token）
              </label>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 opacity-45" />
                <input
                  id="auth-token"
                  type={show ? 'text' : 'password'}
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="输入启动控制台或 .agy-webui.token 中的口令"
                  autoComplete="current-password"
                  autoFocus
                  className="w-full rounded-xl border border-[var(--color-line-strong,rgba(148,163,184,0.3))] bg-black/15 py-2.5 pr-10 pl-9 text-sm outline-none transition focus:border-[var(--okw-accent-line,#6366f1)]"
                />
                <button
                  type="button"
                  onClick={() => setShow((v) => !v)}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded-lg p-1 opacity-55 hover:opacity-100"
                  aria-label="切换口令可见性"
                >
                  {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {error && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={loading || !token.trim()}
              className="okw-send-btn w-full rounded-xl px-4 py-2.5 text-sm font-medium shadow-sm transition disabled:cursor-not-allowed disabled:opacity-45"
            >
              {loading ? '正在验证...' : '进入控制台'}
            </button>
          </form>

          <div className="mt-5 rounded-xl border border-[var(--color-line,rgba(148,163,184,0.16))] bg-black/15 px-3.5 py-2.5 text-xs leading-relaxed opacity-70">
            口令保存在宿主机项目根目录的 <code className="font-mono text-[var(--okw-accent,#6366f1)]">.agy-webui.token</code>（或通过 <code className="font-mono">AUTH_TOKEN</code> 环境变量指定）。
          </div>
        </div>

        <div className="flex justify-center">
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs opacity-60 transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))] hover:opacity-100"
            aria-label="打开 GitHub 项目主页"
          >
            <GitHubIcon className="h-3.5 w-3.5" />
            <span>WilliamLambertCN/agy-webui</span>
          </a>
        </div>
      </div>
    </div>
  );
}
