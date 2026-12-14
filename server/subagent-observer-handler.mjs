import { Buffer } from 'node:buffer';
import { createCipheriv, randomBytes } from 'node:crypto';
import { writeSync } from 'node:fs';
import { connect } from 'node:net';
import process from 'node:process';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const events = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);
const reasons = new Set([
  'NO_TOOL_CALL', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED',
  'ERROR', 'USER_CANCELED', 'TERMINAL_STEP_TYPE', 'TERMINAL_CUSTOM_HOOK', 'INJECTED_RESPONSE',
]);

function childEvent({ conversationId, rootConversationId, hookEventName, terminationReason, fullyIdle }) {
  if (typeof conversationId !== 'string' || !uuid.test(conversationId)) return;
  if (typeof rootConversationId !== 'string' || !uuid.test(rootConversationId)) return;
  if (!events.has(hookEventName) || conversationId.toLowerCase() === rootConversationId.toLowerCase()) return;
  const event = { conversationId, rootConversationId, hookEventName };
  if (hookEventName === 'Stop') {
    if (reasons.has(terminationReason)) event.terminationReason = terminationReason;
    if (typeof fullyIdle === 'boolean') event.fullyIdle = fullyIdle;
  }
  return event;
}

async function readEvent() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) return;
    chunks.push(chunk);
  }
  return childEvent(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

async function forward() {
  const marker = /^([1-9]\d{0,4}):([a-f0-9]{64})$/.exec(process.env.AGY_WEBUI_OBSERVER_V1 ?? '');
  if (!marker || Number(marker[1]) > 65535) return;
  const event = await readEvent();
  if (!event) return;
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(marker[2], 'hex'), nonce);
  const payload = Buffer.concat([cipher.update(JSON.stringify(event)), cipher.final()]);
  const socket = connect(Number(marker[1]), '127.0.0.1');
  socket.on('error', () => socket.destroy());
  socket.setTimeout(500, () => socket.destroy());
  socket.end(Buffer.concat([nonce, cipher.getAuthTag(), payload]));
}

try {
  await forward();
} catch {
} finally {
  writeSync(1, '{}');
}
