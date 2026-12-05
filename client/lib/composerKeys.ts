export interface TextSelectionState {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: 'forward' | 'backward' | 'none' | null;
  shiftKey: boolean;
}

export interface TextSelectionTarget {
  start: number;
  end: number;
  direction: 'forward' | 'backward' | 'none';
}

/**
 * Works around a Chromium/Blink `<textarea>` quirk on Windows where pressing `Ctrl + ArrowLeft`
 * at the beginning of a line (immediately after `\n`) gets stuck on the newline boundary instead
 * of moving up to the previous line.
 *
 * Returns the next selection range ONLY when the active caret is immediately after `\n`;
 * returns `null` everywhere else so native word-jump navigation remains untouched.
 */
export function computeCtrlLeftAcrossNewline(
  state: TextSelectionState
): TextSelectionTarget | null {
  const { text, selectionStart, selectionEnd, selectionDirection, shiftKey } = state;

  if (!shiftKey) {
    if (selectionStart !== selectionEnd) return null;
    if (selectionStart <= 0 || text[selectionStart - 1] !== '\n') return null;
    const nextPos = selectionStart - 1;
    return { start: nextPos, end: nextPos, direction: 'none' };
  }

  const isForward = selectionDirection === 'forward' && selectionStart !== selectionEnd;
  const anchor = isForward ? selectionStart : selectionEnd;
  const focus = isForward ? selectionEnd : selectionStart;
  if (focus <= 0 || text[focus - 1] !== '\n') return null;

  const nextFocus = focus - 1;
  if (nextFocus <= anchor) {
    return { start: nextFocus, end: anchor, direction: 'backward' };
  }
  return { start: anchor, end: nextFocus, direction: 'forward' };
}
