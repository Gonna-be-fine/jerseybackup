import { reportProgress, runWithProgress } from '../common/progress-context';
import { ProgressHub, type ProgressPayload } from './progress-hub';

const collect = () => {
  const frames: Array<{ payload: ProgressPayload; final: boolean }> = [];
  return { frames, listener: (payload: ProgressPayload, final: boolean) => frames.push({ payload, final }) };
};

describe('ProgressHub', () => {
  it('replays buffered events to a late subscriber, then streams live ones', () => {
    const hub = new ProgressHub();
    hub.start('u:1');
    hub.emit('u:1', '正在理解你的需求…');
    hub.emit('u:1', '正在理解你的需求…'); // repeat dropped
    const late = collect();
    hub.subscribe('u:1', late.listener);
    hub.emit('u:1', '上衣：添加斜带');
    hub.finish('u:1', { type: 'done', result: { version: 2 } });
    expect(late.frames.map((f) => f.payload.type)).toEqual(['state', 'progress', 'progress', 'done']);
    expect(late.frames[0].payload).toMatchObject({ running: true, finished: false });
    expect(late.frames.at(-1)).toMatchObject({ final: true, payload: { result: { version: 2 } } });
    hub.onModuleDestroy();
  });

  it('a subscriber that arrives first sees idle, then everything', () => {
    const hub = new ProgressHub();
    const early = collect();
    hub.subscribe('u:2', early.listener);
    expect(early.frames[0].payload).toMatchObject({ type: 'state', running: false, finished: false });
    hub.start('u:2');
    hub.emit('u:2', 'step');
    hub.finish('u:2', { type: 'error', message: 'boom', status: 503 });
    expect(early.frames.map((f) => f.payload.type)).toEqual(['state', 'progress', 'error']);
    hub.onModuleDestroy();
  });

  it('keeps the result for a client that reconnects after the request finished', () => {
    const hub = new ProgressHub();
    hub.start('u:3');
    hub.finish('u:3', { type: 'done', result: 'ok' });
    const after = collect();
    hub.subscribe('u:3', after.listener);
    expect(after.frames[0].payload).toMatchObject({ type: 'state', finished: true });
    expect(after.frames.at(-1)).toMatchObject({ final: true, payload: { type: 'done', result: 'ok' } });
    hub.onModuleDestroy();
  });

  it('reportProgress reaches the scope through awaits and is a no-op outside it', async () => {
    const seen: string[] = [];
    reportProgress('outside'); // must not throw
    await runWithProgress((event) => seen.push(event.text), async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await Promise.all([1, 2].map(async (n) => {
        await Promise.resolve();
        reportProgress(`deep ${n}`);
      }));
    });
    expect(seen).toEqual(['deep 1', 'deep 2']);
  });
});
