import { AsyncLocalStorage } from 'async_hooks';

/**
 * Request-scoped progress reporting. The chat layer opens a scope around one
 * message; any code below it (Agent tool calls, image generation, logo
 * cutout ...) calls reportProgress() without new parameters. Outside a scope
 * reportProgress() is a no-op, so the old HTTP endpoints are unaffected.
 */
export interface ProgressEvent {
  text: string;
  /** Coarse phase: route / edit / design / image / save ... */
  stage?: string;
}

type ProgressSink = (event: ProgressEvent) => void;

const storage = new AsyncLocalStorage<ProgressSink>();

export function runWithProgress<T>(sink: ProgressSink, action: () => Promise<T>): Promise<T> {
  return storage.run(sink, action);
}

export function reportProgress(text: string, stage?: string): void {
  const sink = storage.getStore();
  if (!sink) return;
  try {
    sink({ text, stage });
  } catch {
    // Progress is best effort; it must never break the work it describes.
  }
}
