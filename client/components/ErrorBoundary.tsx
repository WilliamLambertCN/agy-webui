import React from 'react';

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error): void {
    console.error('[AGY WebUI] Uncaught render error:', error);
  }

  render() {
    if (!this.state.error) {
      return this.props.children;
    }

    return (
      <div className="flex h-full w-full items-center justify-center bg-slate-50 p-6 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
        <div className="w-full max-w-md space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-800 dark:bg-slate-900">
          <div className="text-sm font-semibold text-rose-600 dark:text-rose-400">
            页面渲染出现异常
          </div>
          <p className="break-words rounded-xl bg-slate-100 p-3 font-mono text-xs text-slate-700 dark:bg-slate-950 dark:text-slate-300">
            {this.state.error.message || 'Unknown error'}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            通常是服务刚重新构建了新版前端资源，或网络瞬断导致模块加载失败。点击下方按钮刷新即可恢复。
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="w-full rounded-xl bg-indigo-600 px-4 py-2 text-xs font-medium text-white transition hover:bg-indigo-500"
          >
            重新加载页面
          </button>
        </div>
      </div>
    );
  }
}
