import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Brain,
  Cpu,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Paperclip,
  Send,
  Slash,
  Square,
  Workflow,
  X,
} from 'lucide-react';
import type {
  AcpConfigOption,
  AcpModesState,
  AcpSlashCommand,
  ContextUsage,
  FilePreviewRequest,
  SessionSnapshot,
  ToolPermissionOption,
} from '@shared/protocol';
import { api } from '../lib/api';
import { computeCtrlLeftAcrossNewline } from '../lib/composerKeys';
import { addSubagentRequest } from '../lib/subagentDraft';
import { ComposerContextUsage } from './ComposerStatus';
import { CustomSelect } from './CustomSelect';
import { ExecutionModeMenu } from './ExecutionModeMenu';
import type { ImagePreviewTarget } from './ImageLightbox';
import { SessionActivity } from './SessionActivity';

interface ComposerProps {
  sessionId: string | null;
  cwd: string;
  isRunning: boolean;
  sending: boolean;
  onPendingSendChange: (pending: { sessionId: string | null } | null) => void;
  contextUsage?: ContextUsage | null;
  activitySession?: SessionSnapshot | null;
  clockOffsetMs?: number;
  disabled: boolean;
  configOptions: AcpConfigOption[];
  modes: AcpModesState | null;
  toolPermission?: ToolPermissionOption;
  availableCommands: AcpSlashCommand[];
  onSend: (text: string, files: File[], clientMessageId?: string) => Promise<boolean>;
  onCancel: () => void;
  onSetConfig: (configId: string, value: string) => void;
  onSetMode: (modeId: string) => void;
  onSetTurbo: (enabled: boolean) => Promise<void>;
  onOpenResume: () => void;
  onOpenSideChat?: (initialQuestion?: string) => void;
  onPreviewImage: (img: ImagePreviewTarget) => void;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onError?: (msg: string) => void;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

interface PendingAttachment {
  id: string;
  file: File;
  kind: 'image' | 'file';
  previewUrl?: string;
}

const MAX_ATTACHMENTS = 5;
const MAX_SINGLE_FILE_BYTES = 15 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENTS_BYTES = 20 * 1024 * 1024;
const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);
const SAFE_RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif)$/i;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function createClientMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cm_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function triggerViewportResync(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('agy:resync-viewport'));
  }
}

function useMediaMatch(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

function composerPlaceholder(narrow: boolean, running: boolean, touch: boolean): string {
  if (narrow) return running ? '输入消息插话…' : '输入消息…';
  if (running) return '运行中：输入内容可实时插话纠偏，或点右侧停止...';
  return touch
    ? '输入任务、/指令 或 @文件...（回车换行，点右侧按钮发送）'
    : '输入任务、/指令 或 @文件...（Enter 发送，Shift+Enter 换行）';
}

function ComposerOptions({
  model, thought, modes, toolPermission, contextUsage, onSetConfig, onSetMode, onSetTurbo,
}: Pick<ComposerProps, 'modes' | 'toolPermission' | 'contextUsage' | 'onSetConfig' | 'onSetMode' | 'onSetTurbo'> & {
  model?: AcpConfigOption;
  thought?: AcpConfigOption;
}) {
  return (
    <div className="agy-composer-options mb-2 flex flex-wrap items-center gap-1.5 min-[360px]:flex-nowrap">
      <ComposerContextUsage usage={contextUsage} />
      {model && (
        <CustomSelect
          value={model.currentValue}
          onChange={(val) => onSetConfig(model.id, val)}
          ariaLabel="选择模型"
          icon={<Cpu className="h-3.5 w-3.5" />}
          placement="top"
          align="left"
          wrapperClassName="agy-model-select min-w-0 max-w-[46%] sm:max-w-56"
          triggerClassName="max-w-full"
          menuWidthClass="min-w-60 max-w-[85vw] sm:max-w-80"
          options={model.options.map((opt) => ({ value: opt.value, label: opt.name, description: opt.description }))}
        />
      )}
      {thought && (
        <CustomSelect
          value={thought.currentValue}
          onChange={(val) => onSetConfig(thought.id, val)}
          ariaLabel="思考深度"
          icon={<Brain className="h-3.5 w-3.5" />}
          prefix="思考:"
          hidePrefixOnMobile
          placement="top"
          align="left"
          wrapperClassName="agy-thought-select shrink-0"
          menuWidthClass="min-w-40 max-w-60"
          options={thought.options.map((opt) => ({
            value: opt.value,
            label: opt.value.toLowerCase() === 'xhigh' ? 'Xhigh' : opt.name,
            description: opt.description,
          }))}
        />
      )}
      <ExecutionModeMenu modes={modes} toolPermission={toolPermission} onSetMode={onSetMode} onSetTurbo={onSetTurbo} />
    </div>
  );
}

function ComposerActions({
  menuRef, open, disabled, sending, onToggle, onPickImage, onPickFile, onRequestSubagent,
}: {
  menuRef: React.RefObject<HTMLDivElement | null>;
  open: boolean;
  disabled: boolean;
  sending: boolean;
  onToggle: () => void;
  onPickImage: () => void;
  onPickFile: () => void;
  onRequestSubagent: () => void;
}) {
  const menuId = useId();
  const actionsDisabled = disabled || sending;
  const show = open && !actionsDisabled;
  const actionClass = 'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition hover:bg-[var(--color-hover,rgba(148,163,184,0.12))]';
  return (
    <div ref={menuRef} className="agy-composer-attach relative shrink-0">
      <button
        type="button"
        disabled={actionsDisabled}
        onClick={onToggle}
        className="okw-pill agy-attach-trigger flex size-11 items-center justify-center rounded-full border transition disabled:cursor-not-allowed disabled:opacity-40 sm:size-8"
        title="附件与更多操作"
        aria-label="附件与更多操作"
        aria-expanded={show}
        aria-controls={show ? menuId : undefined}
      >
        <Paperclip className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {show && (
        <div id={menuId} className="okw-menu agy-pop-up absolute bottom-full left-0 z-30 mb-2 w-56 max-w-[calc(100vw-2rem)] rounded-xl border p-1 shadow-xl">
          <button type="button" onClick={onPickImage} className={actionClass}>
            <ImageIcon className="h-3.5 w-3.5 shrink-0 text-sky-400" aria-hidden="true" />
            <span>图片 / 相册</span>
          </button>
          <button type="button" onClick={onPickFile} className={actionClass}>
            <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--okw-accent,#6366f1)]" aria-hidden="true" />
            <span>选择文件</span>
          </button>
          <button type="button" onClick={onRequestSubagent} className={actionClass}>
            <Workflow className="h-3.5 w-3.5 shrink-0 text-[var(--okw-accent,#6366f1)]" aria-hidden="true" />
            <span className="min-w-0">
              请求后台子代理
              <span className="block text-[11px] font-normal text-slate-600 dark:text-slate-300">插入提示词，由 AGY 决定是否派发</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

function ComposerEditorMirror({ text }: { text: string }) {
  const mirrorText = !text ? '\u200b' : text.endsWith('\n') ? `${text}\u200b` : text;
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible col-start-1 row-start-1 max-h-32 min-w-0 select-none overflow-hidden whitespace-pre-wrap break-words py-1.5 text-base leading-5 sm:max-h-44 sm:text-sm"
    >
      {mirrorText}
    </div>
  );
}

function ComposerSendControls({ isRunning, disabled, sending, text, attachmentCount, onSend, onCancel }: {
  isRunning: boolean;
  disabled: boolean;
  sending: boolean;
  text: string;
  attachmentCount: number;
  onSend: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="agy-composer-actions flex shrink-0 items-center gap-1 sm:gap-1.5">
      {isRunning && (
        <button
          type="button"
          onClick={onCancel}
          className="flex h-11 min-w-11 items-center justify-center gap-1 rounded-xl bg-rose-600 px-2.5 text-xs font-medium text-white transition hover:bg-rose-500 sm:h-8 sm:min-w-0"
          title="中断当前任务"
          aria-label="中断当前任务"
        >
          <Square className="h-3 w-3 fill-current" aria-hidden="true" />
          <span className="hidden sm:inline">停止</span>
        </button>
      )}

      <button
        type="button"
        onClick={onSend}
        disabled={disabled || sending || (!text.trim() && attachmentCount === 0)}
        className="okw-send-btn flex size-11 items-center justify-center rounded-full shadow-sm transition active:scale-95 disabled:cursor-not-allowed sm:size-9"
        title={isRunning ? '插话纠偏 (Steer)' : '发送'}
        aria-label={sending ? '发送中' : isRunning ? '插话' : '发送'}
      >
        <Send className="h-4 w-4 -translate-x-0.5 translate-y-0.25" aria-hidden="true" />
      </button>
    </div>
  );
}

export function Composer({
  sessionId,
  cwd,
  isRunning,
  sending,
  onPendingSendChange,
  contextUsage,
  activitySession,
  clockOffsetMs = 0,
  disabled,
  configOptions,
  modes,
  toolPermission,
  availableCommands,
  onSend,
  onCancel,
  onSetConfig,
  onSetMode,
  onSetTurbo,
  onOpenResume,
  onOpenSideChat,
  onPreviewImage,
  onOpenFile,
  onError,
  inputRef,
}: ComposerProps) {
  const isTouchDevice = useMediaMatch('(pointer: coarse)');
  const isNarrow = useMediaMatch('(width < 40rem)');
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const setSending = (pending: boolean) => onPendingSendChange(pending ? { sessionId } : null);
  const [fileSuggestions, setFileSuggestions] = useState<string[]>([]);
  const [activeMention, setActiveMention] = useState<{ start: number; query: string } | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRef || internalTextareaRef;
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sessionIdRef = useRef<string | null>(sessionId);
  const pendingSubmitRef = useRef<{ signature: string; clientMessageId: string } | null>(null);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);
  const attachMenuRef = useRef<HTMLDivElement | null>(null);
  const attachmentsRef = useRef<PendingAttachment[]>([]);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  // Revoke any remaining local ObjectURLs on unmount
  useEffect(() => {
    return () => {
      for (const att of attachmentsRef.current) {
        if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
      }
    };
  }, []);

  // Re-sync viewport when user cancels the native mobile file/image picker
  useEffect(() => {
    const imgInput = imageInputRef.current;
    const fileInput = fileInputRef.current;
    const onCancelPicker = () => triggerViewportResync();
    imgInput?.addEventListener('cancel', onCancelPicker);
    fileInput?.addEventListener('cancel', onCancelPicker);
    return () => {
      imgInput?.removeEventListener('cancel', onCancelPicker);
      fileInput?.removeEventListener('cancel', onCancelPicker);
    };
  }, []);

  // Close attachment picker popover on outside click / Escape
  useEffect(() => {
    if (!attachMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (attachMenuRef.current && !attachMenuRef.current.contains(e.target as Node)) {
        setAttachMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (attachMenuRef.current?.contains(document.activeElement)) {
        attachMenuRef.current.querySelector('button')?.focus();
      }
      setAttachMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [attachMenuOpen]);

  const modelOpt = configOptions.find((o) => o.id === 'model' || o.category === 'model');
  const thoughtOpt = configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');

  // Slash menu active when input starts with `/` and has no whitespace yet
  const slashQuery = useMemo(() => {
    if (!text.startsWith('/') || /\s/.test(text)) return null;
    return text.slice(1).toLowerCase();
  }, [text]);

  const matchedCommands = useMemo(() => {
    if (slashQuery === null) return [];
    return availableCommands.filter(
      (c) =>
        c.name.toLowerCase().includes(slashQuery) ||
        c.description.toLowerCase().includes(slashQuery) ||
        (c.aliases || []).some((a) => a.toLowerCase().includes(slashQuery))
    );
  }, [availableCommands, slashQuery]);

  // Debounced `@` file search
  useEffect(() => {
    if (!activeMention || !cwd) {
      setFileSuggestions([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .searchFiles(cwd, activeMention.query)
        .then((res) => {
          if (cancelled) return;
          setFileSuggestions(res.files);
          setSelectedIndex(0);
        })
        .catch(() => {
          if (!cancelled) setFileSuggestions([]);
        });
    }, 160);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeMention, cwd]);

  const detectMention = (value: string, cursorPos: number) => {
    const before = value.slice(0, cursorPos);
    const match = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (match) {
      const start = before.length - match[1].length - 1;
      setActiveMention({ start, query: match[1] });
    } else {
      setActiveMention(null);
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setText(val);
    setSelectedIndex(0);
    detectMention(val, e.target.selectionStart ?? val.length);
  };

  const applySlashCommand = (cmd: AcpSlashCommand) => {
    if (cmd.name === 'resume') {
      setText('');
      onOpenResume();
      return;
    }
    if (cmd.name === 'btw') {
      setText('/btw ');
      textareaRef.current?.focus();
      return;
    }
    if (cmd.source === 'webui') {
      setText('');
      void onSend(`/${cmd.name}`, []);
      return;
    }
    setText(`/${cmd.name} `);
    textareaRef.current?.focus();
  };

  const applyFileMention = (relPath: string) => {
    if (!activeMention) return;
    const el = textareaRef.current;
    const cursorPos = el?.selectionStart ?? text.length;
    const next = `${text.slice(0, activeMention.start)}@${relPath} ${text.slice(cursorPos)}`;
    setText(next);
    setActiveMention(null);
    setFileSuggestions([]);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleRequestSubagent = () => {
    setAttachMenuOpen(false);
    setText(addSubagentRequest);
    setActiveMention(null);
    setFileSuggestions([]);
    const editor = textareaRef.current;
    if (editor) {
      editor.focus();
      window.requestAnimationFrame(() => { editor.scrollTop = 0; });
    }
  };

  const handleSend = async () => {
    if (sending) return;
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    if (trimmed === '/resume' && attachments.length === 0) {
      setText('');
      onOpenResume();
      return;
    }
    const btwMatch = trimmed.match(/^\/btw(?:\s+([\s\S]+))?$/i);
    if (btwMatch && attachments.length === 0 && onOpenSideChat) {
      const sideQuestion = btwMatch[1]?.trim() || undefined;
      setText('');
      onOpenSideChat(sideQuestion);
      return;
    }
    const payloadText = text;
    const payloadItems = attachments;
    const payloadIds = new Set(payloadItems.map((a) => a.id));
    const payloadFiles = payloadItems.map((a) => a.file);
    const submitSignature = JSON.stringify([sessionId ?? '', cwd, payloadText, payloadItems.map((a) => a.id)]);
    const clientMessageId =
      pendingSubmitRef.current && pendingSubmitRef.current.signature === submitSignature
        ? pendingSubmitRef.current.clientMessageId
        : createClientMessageId();
    pendingSubmitRef.current = { signature: submitSignature, clientMessageId };
    setAttachMenuOpen(false);
    setSending(true);
    try {
      const ok = await onSend(payloadText, payloadFiles, clientMessageId);
      if (ok) {
        pendingSubmitRef.current = null;
        for (const item of payloadItems) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
        setText('');
        setAttachments((prev) => prev.filter((a) => !payloadIds.has(a.id)));
        setActiveMention(null);
      } else {
        // Rebind signature to current sessionId in case a draft submit created a new session before timing out
        const latestSessionId = sessionIdRef.current;
        pendingSubmitRef.current = {
          signature: JSON.stringify([latestSessionId ?? '', cwd, payloadText, payloadItems.map((a) => a.id)]),
          clientMessageId,
        };
      }
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;

    // Handle popover keyboard navigation
    if (matchedCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((i) => (i + 1) % matchedCommands.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((i) => (i - 1 + matchedCommands.length) % matchedCommands.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        applySlashCommand(matchedCommands[selectedIndex] || matchedCommands[0]);
        return;
      }
    }

    if (activeMention && fileSuggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((i) => (i + 1) % fileSuggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((i) => (i - 1 + fileSuggestions.length) % fileSuggestions.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        applyFileMention(fileSuggestions[selectedIndex] || fileSuggestions[0]);
        return;
      }
    }

    if (e.key === 'Escape') {
      setActiveMention(null);
      return;
    }

    // Work around Chromium/Windows textarea quirk where Ctrl+ArrowLeft stalls at line start after `\n`
    if (e.key === 'ArrowLeft' && e.ctrlKey && !e.altKey && !e.metaKey) {
      const target = e.currentTarget;
      const nextSel = computeCtrlLeftAcrossNewline({
        text: target.value,
        selectionStart: target.selectionStart ?? 0,
        selectionEnd: target.selectionEnd ?? 0,
        selectionDirection: target.selectionDirection,
        shiftKey: e.shiftKey,
      });
      if (nextSel) {
        e.preventDefault();
        target.setSelectionRange(nextSel.start, nextSel.end, nextSel.direction);
        return;
      }
    }

    // On mobile/touch virtual keyboards (no Shift+Enter), Enter inserts a newline naturally;
    // users tap the Send button. On desktop physical keyboards, Enter sends and Shift+Enter inserts a newline.
    if (e.key === 'Enter' && !e.shiftKey && !isTouchDevice) {
      e.preventDefault();
      void handleSend();
    }
  };

  const addFiles = (files: FileList | File[]) => {
    if (sending) return;
    const list = Array.from(files);
    if (list.length === 0) return;

    let projectedBytes = attachmentsRef.current.reduce((acc, a) => acc + a.file.size, 0);
    let remainingSlots = MAX_ATTACHMENTS - attachmentsRef.current.length;

    if (remainingSlots <= 0) {
      onError?.(`单条消息最多附加 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }

    const added: PendingAttachment[] = [];
    for (const file of list) {
      if (remainingSlots <= 0) {
        onError?.(`超出上限，已仅保留前 ${MAX_ATTACHMENTS} 个附件`);
        break;
      }
      if (file.size === 0) {
        onError?.(`文件「${file.name || '未命名'}」为空，已跳过`);
        continue;
      }
      if (file.size > MAX_SINGLE_FILE_BYTES) {
        onError?.(`附件「${file.name}」超过 15 MB 限制，已跳过`);
        continue;
      }
      if (projectedBytes + file.size > MAX_TOTAL_ATTACHMENTS_BYTES) {
        onError?.('附件总大小超过 20 MB 限制，请减少附件或压缩后重试');
        continue;
      }
      projectedBytes += file.size;
      remainingSlots -= 1;
      const rawMime = (file.type || '').split(';')[0].trim().toLowerCase();
      const mimeLower = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
      const isRasterImage =
        SAFE_RASTER_IMAGE_MIMES.has(mimeLower) ||
        ((!mimeLower || mimeLower === 'application/octet-stream') &&
          SAFE_RASTER_IMAGE_EXT_RE.test(file.name || ''));
      added.push({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        file,
        kind: isRasterImage ? 'image' : 'file',
        previewUrl: isRasterImage ? URL.createObjectURL(file) : undefined,
      });
    }

    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added]);
    }
  };

  const removeAttachment = (id: string) => {
    if (sending) return;
    setAttachments((prev) => {
      const target = prev.find((a) => a.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((a) => a.id !== id);
    });
  };

  const openPicker = (ref: React.RefObject<HTMLInputElement | null>) => {
    if (sending) return;
    setAttachMenuOpen(false);
    if (isTouchDevice) {
      // Blur textarea cleanly BEFORE launching native mobile picker so returning on Cancel never traps --app-height
      textareaRef.current?.blur();
    }
    ref.current?.click();
  };

  const previewPendingFile = async (file: File, sourceEl?: HTMLElement) => {
    const maxPreviewBytes = 512 * 1024;
    try {
      const slice = file.slice(0, maxPreviewBytes);
      const buf = new Uint8Array(await slice.arrayBuffer());
      const sampleLen = Math.min(buf.length, 8192);
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          onError?.(`「${file.name}」为二进制文件，发送后可由 Agent 读取分析`);
          return;
        }
      }
      const content = new TextDecoder('utf-8', { fatal: false }).decode(buf);
      onOpenFile(
        {
          path: file.name,
          localContent: {
            content,
            truncated: file.size > maxPreviewBytes,
            isMarkdown: /\.(md|markdown|mdx)$/i.test(file.name),
          },
        },
        sourceEl
      );
    } catch {
      onError?.(`无法预览文件「${file.name}」`);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      e.preventDefault();
      if (!sending) addFiles(items);
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (sending) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      if (!dragActive) setDragActive(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    setDragActive(false);
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      if (!sending) addFiles(files);
    }
  };

  return (
    <div className="okw-composer-dock safe-pb relative shrink-0 border-t px-3 pt-2.5 sm:px-6">
      <div className="relative mx-auto max-w-4xl">
        {activitySession && <SessionActivity key={activitySession.sessionId} session={activitySession} clockOffsetMs={clockOffsetMs} onOpenFile={onOpenFile} />}
        {/* Slash Commands Popover */}
        {matchedCommands.length > 0 && (
          <div className="okw-menu agy-pop-up absolute right-0 bottom-full left-0 z-30 mb-2 max-h-64 overflow-y-auto rounded-xl border p-1.5 shadow-xl">
            <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              <Slash className="h-3 w-3" />
              指令补全
            </div>
            {matchedCommands.map((cmd, idx) => (
              <button
                key={cmd.name}
                type="button"
                onClick={() => applySlashCommand(cmd)}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                  idx === selectedIndex
                    ? 'bg-indigo-600/15 text-indigo-700 dark:text-indigo-200'
                    : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
                }`}
              >
                <div className="min-w-0">
                  <span className="font-mono font-semibold">/{cmd.name}</span>
                  <span className="ml-2 text-slate-500 dark:text-slate-400">{cmd.description}</span>
                </div>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    cmd.source === 'acp'
                      ? 'bg-sky-500/15 text-sky-600 dark:text-sky-300'
                      : 'bg-purple-500/15 text-purple-600 dark:text-purple-300'
                  }`}
                >
                  {cmd.source === 'acp' ? 'ACP' : 'WebUI'}
                </span>
              </button>
            ))}
          </div>
        )}

        {/* @ File Mention Popover */}
        {activeMention && fileSuggestions.length > 0 && (
          <div className="okw-menu agy-pop-up absolute right-0 bottom-full left-0 z-30 mb-2 max-h-60 overflow-y-auto rounded-xl border p-1.5 shadow-xl">
            <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              <FileCode2 className="h-3 w-3" />
              引用工作区文件
            </div>
            {fileSuggestions.map((file, idx) => (
              <button
                key={file}
                type="button"
                onClick={() => applyFileMention(file)}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-xs transition ${
                  idx === selectedIndex
                    ? 'bg-indigo-600/15 text-indigo-700 dark:text-indigo-200'
                    : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
                }`}
              >
                <span className="truncate">{file}</span>
              </button>
            ))}
          </div>
        )}

        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`okw-composer-card agy-composer-frame sm:rounded-[15px] sm:border sm:px-3 sm:py-2.5 sm:transition${dragActive ? ' agy-composer-drag' : ''}`}
        >
          <ComposerOptions
            model={modelOpt}
            thought={thoughtOpt}
            contextUsage={contextUsage}
            modes={modes}
            toolPermission={toolPermission}
            onSetConfig={onSetConfig}
            onSetMode={onSetMode}
            onSetTurbo={onSetTurbo}
          />

          {/* Pending Attachment Previews (click image thumbnail to view original; click text file to preview) */}
          {attachments.length > 0 && (
            <div className="agy-composer-attachments mb-2 flex flex-wrap items-center gap-2">
              {attachments.map((att) =>
                att.kind === 'image' && att.previewUrl ? (
                  <div key={att.id} className="group relative">
                    <button
                      type="button"
                      onClick={() =>
                        onPreviewImage({
                          src: att.previewUrl!,
                          name: att.file.name,
                          size: att.file.size,
                        })
                      }
                      className="block overflow-hidden rounded-lg border border-slate-300 transition hover:ring-2 hover:ring-indigo-500/50 dark:border-slate-700"
                      title="点击查看原图"
                      aria-label={`查看原图：${att.file.name}`}
                    >
                      <img
                        src={att.previewUrl}
                        alt={att.file.name || 'image'}
                        className="h-16 w-16 object-cover"
                      />
                    </button>
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => removeAttachment(att.id)}
                      className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-slate-900 text-white shadow disabled:cursor-not-allowed disabled:opacity-40"
                      aria-label="移除图片"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : (
                  <div
                    key={att.id}
                    className="flex max-w-[220px] items-center gap-1.5 rounded-xl border border-slate-300 bg-slate-100/90 py-1.5 pr-1.5 pl-2.5 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-200"
                  >
                    <button
                      type="button"
                      onClick={(e) => void previewPendingFile(att.file, e.currentTarget.parentElement ?? e.currentTarget)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-indigo-600 dark:hover:text-indigo-300"
                      title="点击预览文本附件"
                    >
                      <FileText className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
                      <div className="min-w-0">
                        <div className="truncate font-medium">{att.file.name}</div>
                        <div className="font-mono text-[10px] text-slate-400">{formatFileSize(att.file.size)}</div>
                      </div>
                    </button>
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => removeAttachment(att.id)}
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-slate-400 transition hover:bg-slate-200 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-slate-700 dark:hover:text-white"
                      aria-label={`移除附件 ${att.file.name}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )
              )}
            </div>
          )}

          <div className="agy-composer-input contents sm:flex sm:items-end sm:gap-2">
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = '';
                triggerViewportResync();
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = '';
                triggerViewportResync();
              }}
            />

            <ComposerActions
              menuRef={attachMenuRef}
              open={attachMenuOpen}
              disabled={disabled}
              sending={sending}
              onToggle={() => setAttachMenuOpen((v) => !v)}
              onPickImage={() => openPicker(imageInputRef)}
              onPickFile={() => openPicker(fileInputRef)}
              onRequestSubagent={handleRequestSubagent}
            />

            <div className="agy-composer-editor grid max-h-32 min-w-0 flex-1 grid-cols-1 sm:max-h-44">
              <ComposerEditorMirror text={text} />
              <textarea
                ref={textareaRef}
                rows={1}
                enterKeyHint={isTouchDevice ? 'enter' : 'send'}
                value={text}
                onChange={handleChange}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                onFocus={() => {
                  if (isTouchDevice && typeof window !== 'undefined') {
                    window.setTimeout(() => window.scrollTo(0, 0), 80);
                  }
                }}
                disabled={disabled}
                readOnly={sending}
                aria-label="消息"
                placeholder={composerPlaceholder(isNarrow, isRunning, isTouchDevice)}
                className="col-start-1 row-start-1 h-full max-h-32 min-w-0 w-full resize-none overflow-y-auto bg-transparent py-1.5 text-base leading-5 outline-none placeholder:opacity-55 sm:max-h-44 sm:text-sm sm:placeholder:opacity-45"
              />
            </div>

            <ComposerSendControls
              isRunning={isRunning}
              disabled={disabled}
              sending={sending}
              text={text}
              attachmentCount={attachments.length}
              onSend={() => void handleSend()}
              onCancel={onCancel}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
