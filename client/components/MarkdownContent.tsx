import React, { useMemo, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, FileCode2, Film } from 'lucide-react';
import type { FilePreviewRequest } from '@shared/protocol';
import { api } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { getMediaKindFromPath, parseFileLinkHref, parseImageLinkHref } from '../lib/fileLinks';
import { InlineImage } from './InlineImage';
import type { ImagePreviewTarget } from './ImageLightbox';

type OpenFile = (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
type PreviewImage = (img: ImagePreviewTarget) => void;

function renderLocalImage(file: FilePreviewRequest, alt: string | undefined, onPreview?: PreviewImage, onOpen?: OpenFile) {
  const src = api.getWorkspaceMediaUrl(file.path, file.cwd);
  const downloadUrl = api.getWorkspaceMediaUrl(file.path, file.cwd, true);
  const name = file.path.split(/[\\/]/).pop() || file.path;
  const open = onPreview ?? (onOpen && ((_: ImagePreviewTarget, el: HTMLElement) => onOpen(file, el)));
  return <InlineImage key={src} image={{ src, name, downloadUrl }} alt={alt || name} caption={file.path} onOpen={open} />;
}

function fileLineBadge({ startLine, endLine }: FilePreviewRequest): string {
  if (!startLine) return '';
  return endLine && endLine !== startLine ? `L${startLine}-${endLine}` : `L${startLine}`;
}

function FileLink({ file, children, onOpenFile }: { file: FilePreviewRequest; children: React.ReactNode; onOpenFile: OpenFile }) {
  const LinkIcon = getMediaKindFromPath(file.path) === 'video' ? Film : FileCode2;
  const lineBadge = fileLineBadge(file);
  return (
    <button
      type="button"
      data-agy-file-link="1"
      onClick={(e) => onOpenFile(file, e.currentTarget)}
      title={file.path}
      className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 align-baseline font-mono text-[0.82em] font-medium text-indigo-600 no-underline transition hover:bg-indigo-500/20 dark:text-sky-300"
    >
      <LinkIcon className="h-3 w-3 shrink-0" />
      <span>{children}</span>
      {lineBadge && !String(children).includes(lineBadge) && (
        <span className="rounded bg-indigo-500/15 px-1 text-[0.88em] opacity-85">{lineBadge}</span>
      )}
    </button>
  );
}

function markdownUrl(url: string, key: string): string {
  if (/^file:\/\//i.test(url)) return url;
  if ((key === 'href' || key === 'src') && /^[A-Za-z]:[\\/]/.test(url)) return url;
  return defaultUrlTransform(url);
}

export const MarkdownContent = React.memo(function MarkdownContent({
  text,
  onOpenFile,
  onPreviewImage,
  baseFilePath,
  cwd,
}: {
  text: string;
  onOpenFile?: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage?: (img: ImagePreviewTarget) => void;
  baseFilePath?: string;
  cwd?: string;
}) {
  const components = useMemo<Components>(() => ({
    img({ src, alt }) {
      const image = parseImageLinkHref(src, baseFilePath, cwd);
      if (image) return renderLocalImage(image, alt, onPreviewImage, onOpenFile);
      if (src && /^https?:\/\//i.test(src)) {
        const label = alt || '图片';
        return <InlineImage key={src} image={{ src, name: label }} alt={label} onOpen={onPreviewImage} />;
      }
      const file = parseFileLinkHref(src, baseFilePath);
      const label = alt || file?.path.split(/[\\/]/).pop();
      if (file && getMediaKindFromPath(file.path) === 'video') {
        return (
          <span className="my-2 block overflow-hidden rounded-xl border border-slate-200/80 dark:border-white/10">
            <video
              src={api.getWorkspaceMediaUrl(file.path, cwd)}
              controls
              playsInline
              preload="metadata"
              aria-label={label}
              className="okw-workspace-video max-h-96 w-full"
            />
          </span>
        );
      }
      return <span className="font-mono text-xs opacity-70">{label && `[${label}]`}</span>;
    },
    a({ href, children, node }) {
      const image = parseImageLinkHref(href, baseFilePath, cwd);
      if (image) return renderLocalImage(image, typeof children === 'string' ? children : undefined, onPreviewImage, onOpenFile);
      if (node?.children.some((child) => child.type === 'element' && child.tagName === 'img')) {
        return <span>{children}</span>;
      }
      const file = parseFileLinkHref(href, baseFilePath);
      if (file && onOpenFile) return <FileLink file={file} onOpenFile={onOpenFile}>{children}</FileLink>;
      if (href && /^https?:\/\//i.test(href)) {
        return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
      }
      return <span className="font-mono text-indigo-500 dark:text-sky-300">{children}</span>;
    },
    code({ className, children, ...props }) {
      const isBlock = Boolean(className) || String(children).includes('\n');
      if (!isBlock) {
        return (
          <code
            className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[0.82em] text-indigo-700 dark:bg-slate-800 dark:text-sky-300"
            {...props}
          >
            {children}
          </code>
        );
      }
      const lang = (className || '').replace('language-', '');
      const codeText = String(children).replace(/\n$/, '');
      return <CodeBlock code={codeText} lang={lang} />;
    },
  }), [baseFilePath, cwd, onOpenFile, onPreviewImage]);
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={markdownUrl} components={components}>
      {text}
    </ReactMarkdown>
  );
});

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    void copyText(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-slate-200 bg-slate-950 dark:border-slate-800">
      <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900 px-3 py-1 text-[11px] text-slate-400">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-300 hover:bg-slate-800"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-slate-100">
        <code>{code}</code>
      </pre>
    </div>
  );
}
