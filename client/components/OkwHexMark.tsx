import React from 'react';

export function OkwHexMark({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 28 32"
      aria-hidden="true"
      focusable="false"
      className={`okw-hex-mark shrink-0 ${className}`}
    >
      <path
        d="M14 1.5 25.7 8.25v15.5L14 30.5 2.3 23.75V8.25Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
      />
      <path
        d="m14 8 6.8 4v8L14 24l-6.8-4v-8Z"
        fill="currentColor"
        opacity="0.82"
      />
    </svg>
  );
}
