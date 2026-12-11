import { useState } from 'react';
import type { ImagePreviewTarget } from './ImageLightbox';

export function InlineImage({ image, alt, caption, onOpen }: {
  image: ImagePreviewTarget;
  alt: string;
  caption?: string;
  onOpen?: (image: ImagePreviewTarget, source: HTMLElement) => void;
}) {
  const [failed, setFailed] = useState(false);
  const img = !image.src || failed ? (
    <span className="block break-words text-xs opacity-70">图片无法加载：{alt}</span>
  ) : (
    <img
      src={image.src}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className="block h-auto max-h-80 max-w-full rounded-xl border border-slate-200/80 object-contain dark:border-white/10"
    />
  );
  return (
    <span className="my-2 block">
      {image.src && !failed && onOpen ? (
        <button
          type="button"
          aria-label={`查看原图：${alt}`}
          onClick={(e) => onOpen(image, e.currentTarget)}
          className="block w-fit max-w-full cursor-zoom-in rounded-xl transition hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          {img}
        </button>
      ) : img}
      {caption && <span className="mt-1 block font-mono text-[11px] break-all opacity-70">{caption}</span>}
    </span>
  );
}
