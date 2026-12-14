export interface BackgroundCommandTask {
  readonly sessionId: string;
  readonly taskId: string;
  readonly toolCallId: string;
  readonly command: string;
  readonly summary?: string;
  readonly isDaemon: boolean;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly nativeStatus: 2 | 3;
  readonly status: 'running' | 'finished' | 'unknown';
  readonly exitCode?: number;
}
