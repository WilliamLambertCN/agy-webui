import React, { useEffect, useRef, useState } from 'react';
import { Download, Loader2, X, ZoomIn, ZoomOut } from 'lucide-react';

export interface ImagePreviewTarget {
  src: string;
  name?: string;
  size?: number;
  downloadUrl?: string;
}

interface ImageLightboxProps {
  image: ImagePreviewTarget | null;
  onClose: () => void;
}

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ImageLightbox({ image, onClose }: ImageLightboxProps) {
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const imageSrc = image?.src ?? null;

  // Reset load/zoom state ONLY when the target image URL actually changes (never on unrelated parent re-renders)
  useEffect(() => {
    if (!imageSrc) return;
    setError(false);
    setZoomed(false);
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setLoaded(true);
      setDimensions({ width: el.naturalWidth, height: el.naturalHeight });
    } else {
      setLoaded(false);
      setDimensions(null);
    }
  }, [imageSrc]);

  useEffect(() => {
    if (!imageSrc) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [imageSrc]);

  if (!image) return null;

  const sizeLabel = formatBytes(image.size);

  return (
    <div
      className="agy-fade-in fixed inset-0 z-50 flex flex-col bg-slate-950/90 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="原图预览"
      onClick={onClose}
    >
      {/* Top Bar */}
      <div
        className="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-slate-950/70 px-4 py-3 text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">{image.name || '原图预览'}</div>
          {(sizeLabel || dimensions) && (
            <div className="flex items-center gap-2 font-mono text-[11px] text-slate-400">
              {dimensions && <span>{dimensions.width} × {dimensions.height}</span>}
              {dimensions && sizeLabel && <span className="opacity-50">·</span>}
              {sizeLabel && <span>{sizeLabel}</span>}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {loaded && !error && (
            <button
              type="button"
              onClick={() => setZoomed((z) => !z)}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white"
              title={zoomed ? '适应屏幕' : '原始尺寸查看'}
              aria-label={zoomed ? '适应屏幕' : '原始尺寸查看'}
            >
              {zoomed ? <ZoomOut className="h-4 w-4" /> : <ZoomIn className="h-4 w-4" />}
            </button>
          )}
          <a
            href={image.downloadUrl || image.src}
            download={image.name || 'image'}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white"
            title="下载原图"
            aria-label="下载原图"
          >
            <Download className="h-4 w-4" />
          </a>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white"
            title="关闭 (Esc)"
            aria-label="关闭原图预览"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Image Viewport */}
      <div
        className={`flex flex-1 p-4 ${zoomed ? 'overflow-auto' : 'items-center justify-center overflow-hidden'}`}
        onClick={onClose}
      >
        {!loaded && !error && (
          <div
            className="m-auto flex flex-col items-center gap-2 text-xs text-slate-300"
            onClick={(e) => e.stopPropagation()}
          >
            <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
            <span>正在加载原图...</span>
          </div>
        )}
        {error ? (
          <div
            className="m-auto rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
            onClick={(e) => e.stopPropagation()}
          >
            原图加载失败（附件可能已过期清理或网络中断）
          </div>
        ) : (
          <img
            ref={imgRef}
            key={image.src}
            src={image.src}
            alt={image.name || '原图'}
            onLoad={(e) => {
              setLoaded(true);
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDimensions({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
            onError={() => {
              setLoaded(false);
              setError(true);
            }}
            onClick={(e) => {
              e.stopPropagation();
              setZoomed((z) => !z);
            }}
            className={`${loaded ? 'block' : 'hidden'} rounded-lg shadow-2xl transition-transform ${
              zoomed
                ? 'm-auto max-h-none max-w-none shrink-0 cursor-zoom-out'
                : 'max-h-[82vh] max-w-[94vw] cursor-zoom-in object-contain'
            }`}
          />
        )}
      </div>
    </div>
  );
}
