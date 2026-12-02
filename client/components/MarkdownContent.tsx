import React, { useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, FileCode2 } from 'lucide-react';
import type { FilePreviewRequest } from '@shared/protocol';
import { copyText } from '../lib/clipboard';
import { parseFileLinkHref } from '../lib/fileLinks';

export const MarkdownContent = React.memo(function MarkdownContent({
  text,
  onOpenFile,
  baseFilePath,
}: {
  text: string;
  onOpenFile?: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  baseFilePath?: string;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={(url) => (/^file:\/\//i.test(url) ? url : defaultUrlTransform(url))}
      components={{
        a({ href, children }) {
          const fileReq = parseFileLinkHref(href, baseFilePath);
          if (fileReq && onOpenFile) {
            const lineBadge = fileReq.startLine
              ? fileReq.endLine && fileReq.endLine !== fileReq.startLine
                ? `L${fileReq.startLine}-${fileReq.endLine}`
                : `L${fileReq.startLine}`
              : '';
            return (
              <button
                type="button"
                data-agy-file-link="1"
                onClick={(e) => onOpenFile(fileReq, e.currentTarget)}
                title={fileReq.path}
                className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 align-baseline font-mono text-[0.82em] font-medium text-indigo-600 no-underline transition hover:bg-indigo-500/20 dark:text-sky-300"
              >
                <FileCode2 className="h-3 w-3 shrink-0" />
                <span>{children}</span>
                {lineBadge && !String(children).includes(lineBadge) && (
                  <span className="rounded bg-indigo-500/15 px-1 text-[0.88em] opacity-85">{lineBadge}</span>
                )}
              </button>
            );
          }

          if (href && /^https?:\/\//i.test(href)) {
            return (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            );
          }

          return (
            <span className="font-mono text-indigo-500 dark:text-sky-300">
              {children}
            </span>
          );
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
      }}
    >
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
