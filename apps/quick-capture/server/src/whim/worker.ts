import { purgeExpiredAudio, runTranscriptionPass, type Transcriber } from "./transcription.js";
import type { WhimStore } from "./store.js";

export type WhimWorkerOptions = {
  store: WhimStore;
  whimDir: string;
  cortexInboxDir: string;
  transcriber: Transcriber;
  maxAttempts: number;
  intervalMs: number;
  now: () => number;
  onError: (error: unknown) => void;
};

export type WhimWorker = {
  tick(): Promise<void>;
  start(): void;
  stop(): void;
};

const PURGE_EVERY_TICKS = 120;

// Runs one transcription pass per tick. A tick that starts while a pass is still
// running does nothing, so notes are never transcribed in parallel. Pending notes
// are read from disk on each tick, so a note accepted before a restart is picked up.
export function createWhimWorker(options: WhimWorkerOptions): WhimWorker {
  let running = false;
  let ticks = 0;
  let timer: NodeJS.Timeout | undefined;

  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await runTranscriptionPass(options.store, {
        whimDir: options.whimDir,
        cortexInboxDir: options.cortexInboxDir,
        transcriber: options.transcriber,
        maxAttempts: options.maxAttempts,
        now: options.now,
      });
      ticks += 1;
      if (ticks % PURGE_EVERY_TICKS === 1) {
        purgeExpiredAudio({ whimDir: options.whimDir, now: options.now });
      }
    } catch (error) {
      options.onError(error);
    } finally {
      running = false;
    }
  };

  return {
    tick,
    start() {
      void tick();
      timer = setInterval(() => void tick(), options.intervalMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
