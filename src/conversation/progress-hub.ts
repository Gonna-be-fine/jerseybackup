import { Injectable, OnModuleDestroy } from '@nestjs/common';

export type ProgressPayload =
  | { type: 'state'; running: boolean; finished: boolean }
  | { type: 'progress'; text: string; stage?: string; at: number }
  | { type: 'done'; result: unknown }
  | { type: 'error'; message: string; status?: number };

/** final = the last frame of this request: the subscriber may close its stream. */
export type ProgressListener = (payload: ProgressPayload, final: boolean) => void;

interface Entry {
  state: 'idle' | 'running' | 'finished';
  events: ProgressPayload[];
  final?: ProgressPayload;
  listeners: Set<ProgressListener>;
  expires: number;
}

/** Keep finished results this long so a client that lost its connection can still collect them. */
const KEEP_MS = 10 * 60 * 1000;
const MAX_EVENTS = 60;

/**
 * In-memory progress channel per chat request (key = user + clientMessageId).
 * A subscriber gets the current state, every buffered event, then live ones,
 * so subscribing before, during or shortly after the request all work.
 * Single-process only: behind several instances use Redis pub/sub instead.
 */
@Injectable()
export class ProgressHub implements OnModuleDestroy {
  private readonly entries = new Map<string, Entry>();
  private readonly sweeper = setInterval(() => this.sweep(), 60 * 1000);

  constructor() {
    this.sweeper.unref?.();
  }

  onModuleDestroy() {
    clearInterval(this.sweeper);
  }

  static keyOf(userId: number, clientMessageId: string): string {
    return `${userId}:${clientMessageId}`;
  }

  subscribe(key: string, listener: ProgressListener): () => void {
    const entry = this.entry(key);
    listener({ type: 'state', running: entry.state === 'running', finished: entry.state === 'finished' }, false);
    for (const event of entry.events) listener(event, false);
    if (entry.final) {
      listener(entry.final, true);
      return () => undefined;
    }
    entry.listeners.add(listener);
    return () => entry.listeners.delete(listener);
  }

  start(key: string): void {
    const entry = this.entry(key);
    entry.state = 'running';
    entry.events = [];
    entry.final = undefined;
    entry.expires = Date.now() + KEEP_MS;
  }

  emit(key: string, text: string, stage?: string): void {
    const entry = this.entries.get(key);
    if (!entry || entry.state !== 'running') return;
    const last = entry.events[entry.events.length - 1];
    if (last?.type === 'progress' && last.text === text) return; // no repeats
    const event: ProgressPayload = { type: 'progress', text: text.slice(0, 200), stage, at: Date.now() };
    entry.events.push(event);
    if (entry.events.length > MAX_EVENTS) entry.events.splice(0, entry.events.length - MAX_EVENTS);
    for (const listener of entry.listeners) listener(event, false);
  }

  finish(key: string, payload: Extract<ProgressPayload, { type: 'done' | 'error' }>): void {
    const entry = this.entry(key);
    entry.state = 'finished';
    entry.final = payload;
    entry.expires = Date.now() + KEEP_MS;
    for (const listener of entry.listeners) listener(payload, true);
    entry.listeners.clear();
  }

  private entry(key: string): Entry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { state: 'idle', events: [], listeners: new Set(), expires: Date.now() + KEEP_MS };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private sweep() {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.expires < now && entry.state !== 'running' && !entry.listeners.size) this.entries.delete(key);
    }
  }
}
