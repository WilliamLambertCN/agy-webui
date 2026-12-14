import assert from 'node:assert/strict';
import test from 'node:test';
import { GenerationMetricsScheduler } from '../server/generation-metrics-scheduler.js';

test('coalesces repeated events and awaits one queued read when flushing', async () => {
  let calls = 0;
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const scheduler = new GenerationMetricsScheduler(async () => {
    calls += 1;
    if (calls === 1) { signalStarted(); await gate; }
  }, (error) => { throw error; });
  scheduler.schedule();
  scheduler.schedule();
  const flushed = scheduler.flush();
  await started;
  scheduler.schedule();
  scheduler.schedule();
  assert.equal(calls, 1);
  release();
  await flushed;
  assert.equal(calls, 2);
  scheduler.dispose();
});

test('automatically collects scheduled work and dispose drops pending events', async () => {
  let calls = 0;
  let signalDone!: () => void;
  const done = new Promise<void>((resolve) => { signalDone = resolve; });
  const scheduler = new GenerationMetricsScheduler(async () => { calls += 1; signalDone(); }, () => {}, 5);
  const watchdog = setTimeout(() => signalDone(), 1_000);
  scheduler.schedule();
  await done;
  clearTimeout(watchdog);
  assert.equal(calls, 1);
  scheduler.schedule();
  scheduler.dispose();
  await scheduler.flush();
  scheduler.schedule();
  assert.equal(calls, 1);
});

test('dispose during a running read drops subsequently queued work', async () => {
  let calls = 0;
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const scheduler = new GenerationMetricsScheduler(async () => { calls += 1; signalStarted(); await gate; }, () => {});
  scheduler.schedule();
  const flushed = scheduler.flush();
  await started;
  scheduler.schedule();
  scheduler.dispose();
  release();
  await flushed;
  assert.equal(calls, 1);
});

test('reports collection failures without turning them into unhandled timer rejections', async () => {
  const failure = new Error('synthetic failure');
  const errors: unknown[] = [];
  const scheduler = new GenerationMetricsScheduler(async () => { throw failure; }, (error) => errors.push(error));
  scheduler.schedule();
  await scheduler.flush();
  assert.deepEqual(errors, [failure]);
  scheduler.dispose();
});
