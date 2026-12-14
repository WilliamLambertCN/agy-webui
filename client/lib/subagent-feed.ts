import { createContext } from 'react';
import type { ClientWsMessage, ServerWsMessage, SessionSnapshot, SubagentFrame } from '@shared/protocol';
import { applyDeltaToSnapshot } from './session-delta';

export type SubagentContent =
  | { phase: 'loading' | 'offline' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; snapshot: SessionSnapshot; live: boolean };

interface Selection {
  rootId: string;
  id: string;
  listener: (content: SubagentContent) => void;
}

export interface SubagentDetail {
  rootId: string;
  id: string;
  restore: (list: boolean) => void;
}

export class SubagentFeed {
  private detail?: SubagentDetail;
  current = () => this.detail;

  show(detail?: SubagentDetail) {
    this.detail = detail;
    for (const listener of this.listeners) listener();
  }

  private send?: (msg: ClientWsMessage) => boolean;
  private readonly listeners = new Set<() => void>();
  private socketOpen = false;
  private acpReady = true;
  private waitingRoot = false;
  private selection?: Selection;
  private content: SubagentContent = { phase: 'loading' };

  online = () => this.socketOpen && this.acpReady && !this.waitingRoot;

  listen = (callback: () => void) => {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  };

  private update(content: SubagentContent) {
    this.content = content;
    this.selection?.listener(content);
  }

  private refresh() {
    for (const listener of this.listeners) listener();
    if (!this.selection) return;
    if (!this.online()) return this.update({ phase: 'offline' });
    this.update({ phase: 'loading' });
    if (!this.send?.({ type: 'subscribe', sessionId: this.selection.id })) this.update({ phase: 'offline' });
  }

  connection(open: boolean, send?: (msg: ClientWsMessage) => boolean) {
    this.send = open ? send : undefined;
    this.socketOpen = open;
    if (!open) this.waitingRoot = true;
    this.refresh();
  }

  watch(rootId: string, id: string, listener: Selection['listener']) {
    this.unwatch();
    const selection = { rootId, id, listener };
    this.selection = selection;
    this.refresh();
    return () => {
      if (this.selection === selection) this.unwatch();
    };
  }

  private unwatch() {
    if (this.selection) this.send?.({ type: 'unsubscribe', sessionId: this.selection.id });
    this.selection = undefined;
    this.content = { phase: 'loading' };
  }

  private rootReady(rootId: string) {
    if (!this.waitingRoot || (this.selection && this.selection.rootId !== rootId)) return;
    this.waitingRoot = false;
    this.refresh();
  }

  receive(msg: ServerWsMessage) {
    if (msg.type === 'acp_status') {
      this.acpReady = msg.connected;
      this.refresh();
    } else if (msg.type === 'session_snapshot') {
      this.rootReady(msg.snapshot.sessionId);
    } else if (msg.type === 'session_delta' && msg.patch.kind === 'subagents_update') {
      this.rootReady(msg.sessionId);
    } else if ('rootId' in msg) {
      this.receiveChild(msg);
    } else if (msg.type === 'error' && this.selection && msg.sessionId === this.selection.id) {
      this.update({ phase: 'error', message: msg.message });
    }
  }

  private receiveChild(msg: SubagentFrame) {
    if (!this.online() || msg.rootId !== this.selection?.rootId) return;
    const id = msg.type === 'subagent_snapshot' ? msg.snapshot.sessionId : msg.sessionId;
    if (id !== this.selection.id) return;
    if (msg.type === 'subagent_snapshot') {
      this.update({ phase: 'ready', snapshot: msg.snapshot, live: msg.live });
    } else if (msg.type === 'subagent_error') {
      this.update({ phase: 'error', message: msg.message });
    } else if (this.content.phase === 'ready') {
      const current = this.content.snapshot;
      const snapshot = msg.type === 'subagent_control'
        ? { ...current, subagentControl: msg.control }
        : applyDeltaToSnapshot(current, msg.patch);
      this.update({ ...this.content, snapshot });
    }
  }
}

export const SubagentContext = createContext<SubagentFeed | null>(null);
