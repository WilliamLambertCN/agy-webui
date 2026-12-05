export const CHAT_SCROLL_UP_EPSILON_PX = 1;
export const CHAT_UNPIN_STREAMING_PX = 12;
export const CHAT_UNPIN_IDLE_PX = 48;
export const CHAT_REPIN_BOTTOM_PX = 32;

export interface ResolveChatPinInput {
  wasPinned: boolean;
  prevScrollTop: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  isRunning: boolean;
}

/**
 * Computes the next stick-to-bottom pin state on a scroll event.
 *
 * When already pinned, only unpins if `scrollTop` actually moved upward and
 * away from the bottom. This prevents queued async `scroll` events from
 * programmatic `scrollTop = scrollHeight` writes from unpinning when rapid
 * streaming chunks grow `scrollHeight` before the next layout pass runs.
 */
export function resolveNextChatPinnedState(input: ResolveChatPinInput): boolean {
  const { wasPinned, prevScrollTop, scrollTop, scrollHeight, clientHeight, isRunning } = input;
  const distFromBottom = scrollHeight - scrollTop - clientHeight;

  if (wasPinned) {
    const scrolledUp = scrollTop < prevScrollTop - CHAT_SCROLL_UP_EPSILON_PX;
    if (!scrolledUp) {
      return true;
    }
    const unpinThreshold = isRunning ? CHAT_UNPIN_STREAMING_PX : CHAT_UNPIN_IDLE_PX;
    return distFromBottom < unpinThreshold;
  }

  // Already unpinned: re-pin if literally at the bottom edge (e.g. clamped or content shrank to fit),
  // otherwise require an actual downward scroll into the bottom band (never re-pin while scrolling up, R25-01).
  if (distFromBottom <= CHAT_SCROLL_UP_EPSILON_PX) {
    return true;
  }
  const scrolledDown = scrollTop > prevScrollTop;
  return scrolledDown && distFromBottom <= CHAT_REPIN_BOTTOM_PX;
}

export interface ResolvePrependScrollInput {
  isCurrentlyPinned: boolean;
  hasNewUserMessage: boolean;
  currentScrollTop: number;
  currentScrollHeight: number;
  prevScrollHeight: number;
  prevAnchorOffset: number | null;
  nextAnchorOffset: number | null;
}

export type PrependScrollAction =
  | { kind: 'pin_bottom' }
  | { kind: 'preserve_position'; nextScrollTop: number };

/**
 * Decides how `ChatArea` should adjust scroll position when older history messages
 * are prepended at the top of the list (R28-02).
 *
 * Always honors the user's LIVE pin intent (e.g. sent a new message or scrolled back
 * to bottom while pagination was in-flight) instead of restoring a stale request-time
 * snapshot. Only shifts `scrollTop` to preserve reading position when the user is
 * still unpinned and browsing history.
 */
export function resolvePrependScrollAction(input: ResolvePrependScrollInput): PrependScrollAction {
  if (input.hasNewUserMessage || input.isCurrentlyPinned) {
    return { kind: 'pin_bottom' };
  }

  const delta =
    input.prevAnchorOffset !== null && input.nextAnchorOffset !== null
      ? input.nextAnchorOffset - input.prevAnchorOffset
      : Math.max(0, input.currentScrollHeight - input.prevScrollHeight);

  return {
    kind: 'preserve_position',
    nextScrollTop: Math.max(0, input.currentScrollTop + delta),
  };
}
