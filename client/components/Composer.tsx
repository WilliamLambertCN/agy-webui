import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Brain,
  Cpu,
  FileCode2,
  ImagePlus,
  Send,
  ShieldCheck,
  Slash,
  Square,
  X,
} from 'lucide-react';
import type {
  AcpConfigOption,
  AcpModesState,
  AcpSlashCommand,
  ImageAttachment,
} from '@shared/protocol';
import { api } from '../lib/api';
import { CustomSelect } from './CustomSelect';

interface ComposerProps {
  cwd: string;
  isRunning: boolean;
  disabled: boolean;
  configOptions: AcpConfigOption[];
  modes: AcpModesState | null;
  availableCommands: AcpSlashCommand[];
  onSend: (text: string, images: ImageAttachment[]) => Promise<boolean>;
  onCancel: () => void;
  onSetConfig: (configId: string, value: string) => void;
  onSetMode: (modeId: string) => void;
  onOpenResume: () => void;
  onError?: (msg: string) => void;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

const MAX_IMAGES = 4;
const MAX_SINGLE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;

function useIsTouchDevice(): boolean {
  const [isTouch, setIsTouch] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(pointer: coarse)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(pointer: coarse)');
    const onChange = (e: MediaQueryListEvent) => setIsTouch(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return isTouch;
}

export function Composer({
  cwd,
  isRunning,
  disabled,
  configOptions,
  modes,
  availableCommands,
  onSend,
  onCancel,
  onSetConfig,
  onSetMode,
  onOpenResume,
  onError,
  inputRef,
}: ComposerProps) {
  const isTouchDevice = useIsTouchDevice();
  const [text, setText] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [fileSuggestions, setFileSuggestions] = useState<string[]>([]);
  const [activeMention, setActiveMention] = useState<{ start: number; query: string } | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRef || internalTextareaRef;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingImageBytesRef = useRef(0);
  const pendingImageCountRef = useRef(0);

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

  // Auto-resize textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const maxHeight = isTouchDevice ? 120 : 180;
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, [text, isTouchDevice, textareaRef]);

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

  const handleSend = async () => {
    if (sending) return;
    const trimmed = text.trim();
    if (!trimmed && images.length === 0) return;
    if (trimmed === '/resume') {
      setText('');
      onOpenResume();
      return;
    }
    const payloadText = text;
    const payloadImages = images;
    setSending(true);
    try {
      const ok = await onSend(payloadText, payloadImages);
      if (ok) {
        setText('');
        setImages([]);
        setActiveMention(null);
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

    // On mobile/touch virtual keyboards (no Shift+Enter), Enter inserts a newline naturally;
    // users tap the Send button. On desktop physical keyboards, Enter sends and Shift+Enter inserts a newline.
    if (e.key === 'Enter' && !e.shiftKey && !isTouchDevice) {
      e.preventDefault();
      void handleSend();
    }
  };

  const addImageFiles = (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => f.type.startsWith('image/'));
    if (list.length === 0) return;

    const currentBytes =
      images.reduce((acc, img) => acc + Math.ceil((img.data.length * 3) / 4), 0) +
      pendingImageBytesRef.current;
    let projectedBytes = currentBytes;
    let remainingSlots = MAX_IMAGES - images.length - pendingImageCountRef.current;

    if (remainingSlots <= 0) {
      onError?.(`单条消息最多附加 ${MAX_IMAGES} 张图片`);
      return;
    }

    for (const file of list) {
      if (remainingSlots <= 0) {
        onError?.(`超出上限，已仅保留前 ${MAX_IMAGES} 张图片`);
        break;
      }
      if (file.size > MAX_SINGLE_IMAGE_BYTES) {
        onError?.(`图片「${file.name}」超过 10 MB 限制，已跳过`);
        continue;
      }
      if (projectedBytes + file.size > MAX_TOTAL_IMAGE_BYTES) {
        onError?.('图片总大小超过 12 MB 限制，请减少图片或压缩后重试');
        continue;
      }
      projectedBytes += file.size;
      remainingSlots -= 1;
      pendingImageBytesRef.current += file.size;
      pendingImageCountRef.current += 1;

      const reader = new FileReader();
      const releasePending = () => {
        pendingImageBytesRef.current = Math.max(0, pendingImageBytesRef.current - file.size);
        pendingImageCountRef.current = Math.max(0, pendingImageCountRef.current - 1);
      };
      reader.onload = () => {
        releasePending();
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        if (comma < 0) return;
        const base64 = result.slice(comma + 1);
        setImages((prev) =>
          prev.length >= MAX_IMAGES
            ? prev
            : [...prev, { name: file.name, mimeType: file.type, data: base64 }]
        );
      };
      reader.onerror = releasePending;
      reader.onabort = releasePending;
      reader.readAsDataURL(file);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      const imageFiles = Array.from(items).filter((f) => f.type.startsWith('image/'));
      if (imageFiles.length > 0) {
        e.preventDefault();
        addImageFiles(imageFiles);
      }
    }
  };

  return (
    <div className="safe-pb relative shrink-0 border-t border-slate-200 bg-white px-3 pt-2.5 dark:border-slate-800 dark:bg-slate-900 sm:px-6">
      <div className="relative mx-auto max-w-4xl">
        {/* Slash Commands Popover */}
        {matchedCommands.length > 0 && (
          <div className="agy-pop-up absolute right-0 bottom-full left-0 z-30 mb-2 max-h-64 overflow-y-auto rounded-xl border border-slate-200 bg-white/95 p-1.5 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95">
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
          <div className="agy-pop-up absolute right-0 bottom-full left-0 z-30 mb-2 max-h-60 overflow-y-auto rounded-xl border border-slate-200 bg-white/95 p-1.5 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95">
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

        {/* Control Bar: Compact, content-hugging pills on one balanced horizontal row (wraps gracefully only below 360px) */}
        {(modelOpt || thoughtOpt || modes) && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5 min-[360px]:flex-nowrap">
            {modelOpt && (
              <CustomSelect
                value={modelOpt.currentValue}
                onChange={(val) => onSetConfig(modelOpt.id, val)}
                ariaLabel="选择模型"
                icon={<Cpu className="h-3.5 w-3.5" />}
                placement="top"
                align="left"
                wrapperClassName="min-w-0 max-w-[46%] sm:max-w-56"
                triggerClassName="max-w-full"
                menuWidthClass="min-w-60 max-w-[85vw] sm:max-w-80"
                options={modelOpt.options.map((opt) => ({
                  value: opt.value,
                  label: opt.name,
                  description: opt.description,
                }))}
              />
            )}

            {thoughtOpt && (
              <CustomSelect
                value={thoughtOpt.currentValue}
                onChange={(val) => onSetConfig(thoughtOpt.id, val)}
                ariaLabel="思考深度"
                icon={<Brain className="h-3.5 w-3.5" />}
                prefix="思考:"
                hidePrefixOnMobile
                placement="top"
                align="left"
                wrapperClassName="shrink-0"
                menuWidthClass="min-w-40 max-w-60"
                options={thoughtOpt.options.map((opt) => ({
                  value: opt.value,
                  label: opt.name,
                  description: opt.description,
                }))}
              />
            )}

            {modes && modes.availableModes.length > 0 && (
              <CustomSelect
                value={modes.currentModeId}
                onChange={(val) => onSetMode(val)}
                ariaLabel="执行模式"
                icon={<ShieldCheck className="h-3.5 w-3.5" />}
                prefix="模式:"
                hidePrefixOnMobile
                placement="top"
                align="right"
                wrapperClassName="shrink-0"
                menuWidthClass="min-w-56 max-w-[82vw] sm:max-w-72"
                options={modes.availableModes.map((m) => ({
                  value: m.id,
                  label: m.name,
                  description: m.description,
                }))}
              />
            )}
          </div>
        )}

        {/* Attached Image Previews */}
        {images.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {images.map((img, idx) => (
              <div key={idx} className="relative">
                <img
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={img.name || 'image'}
                  className="h-16 w-16 rounded-lg border border-slate-300 object-cover dark:border-slate-700"
                />
                <button
                  type="button"
                  onClick={() => setImages((prev) => prev.filter((_, i) => i !== idx))}
                  className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-slate-900 text-white shadow"
                  aria-label="移除图片"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Input Box */}
        <div className="flex items-end gap-2 rounded-2xl border border-slate-300 bg-slate-50 px-2.5 py-2 focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-500/20 dark:border-slate-700 dark:bg-slate-950">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) addImageFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-slate-500 transition hover:bg-slate-200 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            title="上传图片或截图"
            aria-label="上传图片或截图"
          >
            <ImagePlus className="h-4 w-4" />
          </button>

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
            placeholder={
              isRunning
                ? '运行中：输入内容可实时插话纠偏，或点右侧停止...'
                : isTouchDevice
                  ? '输入任务、/指令 或 @文件...（回车换行，点右侧按钮发送）'
                  : '输入任务、/指令 或 @文件...（Enter 发送，Shift+Enter 换行）'
            }
            className="max-h-32 flex-1 resize-none bg-transparent py-1.5 text-sm text-slate-900 outline-none placeholder:text-slate-400 dark:text-slate-100 sm:max-h-44"
          />

          <div className="flex shrink-0 items-center gap-1.5">
            {isRunning && (
              <button
                type="button"
                onClick={onCancel}
                className="flex h-8 items-center gap-1 rounded-xl bg-rose-600 px-2.5 text-xs font-medium text-white transition hover:bg-rose-500"
                title="中断当前任务"
              >
                <Square className="h-3 w-3 fill-current" />
                <span className="hidden sm:inline">停止</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={disabled || sending || (!text.trim() && images.length === 0)}
              className="flex h-8 items-center gap-1 rounded-xl bg-indigo-600 px-3 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
              title={isRunning ? '插话纠偏 (Steer)' : '发送'}
            >
              <Send className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{isRunning ? '插话' : '发送'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
