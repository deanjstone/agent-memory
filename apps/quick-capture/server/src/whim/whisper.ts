import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { Transcriber } from "./transcription.js";

export type CommandWrapper = {
  command: string;
  args: string[];
};

export type WhisperOptions = {
  binary: string;
  model: string;
  threads: number;
  timeoutMs: number;
  ffmpegBinary?: string;
  wrapper?: CommandWrapper;
};

export type WhisperLimits = {
  memoryMax: string;
  cpuQuota: string;
};

type Invocation = { command: string; args: string[] };

const NO_SPEECH_TEXT = "(no speech detected)";
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

// A transient user scope caps the transcriber's memory with no swap and its CPU
// share, so an over-limit run is killed alone and the server and other services are not.
export function systemdMemoryCpuWrapper(limits: WhisperLimits): CommandWrapper {
  return {
    command: "systemd-run",
    args: [
      "--user",
      "--scope",
      "--quiet",
      "-p",
      `MemoryMax=${limits.memoryMax}`,
      "-p",
      "MemorySwapMax=0",
      "-p",
      `CPUQuota=${limits.cpuQuota}`,
      "--",
    ],
  };
}

function wrapInvocation(options: WhisperOptions, binary: string, args: string[]): Invocation {
  if (!options.wrapper) return { command: binary, args };
  return {
    command: options.wrapper.command,
    args: [...options.wrapper.args, binary, ...args],
  };
}

export function buildWhisperInvocation(options: WhisperOptions, audioPath: string): Invocation {
  return wrapInvocation(options, options.binary, [
    "-m", options.model,
    "-f", audioPath,
    "-t", String(options.threads),
    "-l", "en",
    "-nt", "-np", "-nf",
  ]);
}

// whisper-cli reads wav, mp3, flac and ogg, not m4a, so each note is converted first.
// 16 kHz mono 16-bit PCM is the format whisper.cpp expects.
export function buildFfmpegInvocation(options: WhisperOptions, inputPath: string, outputPath: string): Invocation {
  return wrapInvocation(options, options.ffmpegBinary ?? "ffmpeg", [
    "-i", inputPath,
    "-vn",
    "-ar", "16000",
    "-ac", "1",
    "-c:a", "pcm_s16le",
    outputPath,
  ]);
}

function runCommand(invocation: Invocation, options: WhisperOptions, label: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      invocation.command,
      invocation.args,
      { timeout: options.timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          reject(new Error(`${label} failed: ${error.message}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

// whisper-cli, run one note at a time. The m4a is converted to a temporary wav beside it,
// which is removed after the run, whatever the outcome. The original audio is never changed.
export function createWhisperTranscriber(options: WhisperOptions): Transcriber {
  return {
    async transcribe(audioPath) {
      const wavPath = join(dirname(audioPath), `.tmp-${basename(audioPath, extname(audioPath))}.wav`);
      try {
        await runCommand(buildFfmpegInvocation(options, audioPath, wavPath), options, "ffmpeg");
        const stdout = await runCommand(buildWhisperInvocation(options, wavPath), options, "whisper-cli");
        const transcript = stdout.trim();
        return transcript.length === 0 ? NO_SPEECH_TEXT : transcript;
      } finally {
        await rm(wavPath, { force: true });
      }
    },
  };
}
