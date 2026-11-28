import type {
  CliCommandResult,
  ClientWsMessage,
  FilePreviewResponse,
  GitStatusSummary,
  ServerWsMessage,
  SessionSnapshot,
  SessionSummary,
  SystemStatus,
  UsageSummary,
} from '@shared/protocol';

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const text = await res.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    const msg =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new ApiError(msg, res.status);
  }
  return data as T;
}

export const api = {
  checkAuth: () => fetchJson<{ authenticated: boolean }>('/api/auth/me'),
  login: (token: string) =>
    fetchJson<{ ok: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  logout: () => fetchJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  getStatus: () => fetchJson<SystemStatus>('/api/status'),
  getUsage: (refresh = false) =>
    fetchJson<UsageSummary>(`/api/usage${refresh ? '?refresh=1' : ''}`),
  getConfig: () =>
    fetchJson<{ settingsPath: string; settings: Record<string, unknown> }>('/api/config'),
  runCliCommand: (cmd: string, refresh = false) =>
    fetchJson<CliCommandResult>(
      `/api/cli/${encodeURIComponent(cmd)}${refresh ? '?refresh=1' : ''}`
    ),
  listSessions: (workspace?: string) => {
    const qs = workspace ? `?workspace=${encodeURIComponent(workspace)}` : '';
    return fetchJson<{ sessions: SessionSummary[] }>(`/api/sessions${qs}`);
  },
  createSession: (
    cwd: string,
    prefs?: { model?: string; thoughtLevel?: string; mode?: string }
  ) =>
    fetchJson<SessionSnapshot>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ cwd, ...(prefs || {}) }),
    }),
  loadSession: (
    sessionId: string,
    cwd?: string,
    reload = false,
    prefs?: { model?: string; thoughtLevel?: string }
  ) => {
    const params = new URLSearchParams();
    if (cwd) params.set('cwd', cwd);
    if (reload) params.set('reload', '1');
    if (prefs?.model) params.set('model', prefs.model);
    if (prefs?.thoughtLevel) params.set('thoughtLevel', prefs.thoughtLevel);
    const qs = params.toString();
    return fetchJson<SessionSnapshot>(
      `/api/sessions/${encodeURIComponent(sessionId)}${qs ? `?${qs}` : ''}`
    );
  },
  getGitStatus: (cwd: string) =>
    fetchJson<GitStatusSummary>(`/api/workspaces/git/status?cwd=${encodeURIComponent(cwd)}`),
  getGitDiff: (cwd: string, file?: string) => {
    const params = new URLSearchParams({ cwd });
    if (file) params.set('file', file);
    return fetchJson<{ diff: string; stagedDiff: string }>(`/api/workspaces/git/diff?${params.toString()}`);
  },
  searchFiles: (cwd: string, q: string) => {
    const params = new URLSearchParams({ cwd, q });
    return fetchJson<{ files: string[] }>(`/api/workspaces/files?${params.toString()}`);
  },
  getFilePreview: (filePath: string, cwd?: string) => {
    const params = new URLSearchParams({ path: filePath });
    if (cwd) params.set('cwd', cwd);
    return fetchJson<FilePreviewResponse>(`/api/workspaces/file?${params.toString()}`);
  },
};

export class ReconnectingWsClient {
  private ws: WebSocket | null = null;
  private closedManually = false;
  private reconnectAttempt = 0;
  private consecutiveFailures = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private readonly onMessage: (msg: ServerWsMessage) => void;
  private readonly onStateChange: (connected: boolean) => void;
  private readonly onConsecutiveFailure?: () => void;

  constructor(
    onMessage: (msg: ServerWsMessage) => void,
    onStateChange: (connected: boolean) => void,
    onConsecutiveFailure?: () => void
  ) {
    this.onMessage = onMessage;
    this.onStateChange = onStateChange;
    this.onConsecutiveFailure = onConsecutiveFailure;
  }

  connect(): void {
    this.closedManually = false;
    this.openSocket();
  }

  private openSocket(): void {
    if (this.closedManually) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    this.ws = ws;
    let opened = false;

    ws.onopen = () => {
      opened = true;
      this.reconnectAttempt = 0;
      this.consecutiveFailures = 0;
      this.onStateChange(true);
      this.startPing();
    };

    ws.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(String(evt.data)) as ServerWsMessage;
        this.onMessage(parsed);
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onclose = (evt) => {
      this.stopPing();
      this.onStateChange(false);
      if (!this.closedManually) {
        if (evt.code === 4001) {
          this.onConsecutiveFailure?.();
          return;
        }
        if (!opened) {
          this.consecutiveFailures += 1;
          if (this.consecutiveFailures >= 2) {
            this.onConsecutiveFailure?.();
          }
        }
        const delay = Math.min(800 * 2 ** this.reconnectAttempt, 8000);
        this.reconnectAttempt += 1;
        this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
      }
    };

    ws.onerror = () => {
      // onclose will handle reconnect
    };
  }

  send(msg: ClientWsMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = window.setInterval(() => {
      this.send({ type: 'ping' });
    }, 25_000);
  }

  private stopPing(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  disconnect(): void {
    this.closedManually = true;
    this.stopPing();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
