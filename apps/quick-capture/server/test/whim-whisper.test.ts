import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWhisperInvocation,
  createWhisperTranscriber,
  systemdMemoryCpuWrapper,
} from "../src/whim/whisper.js";

describe("buildWhisperInvocation", () => {
  it("runs whisper-cli with the model, the audio, a thread count and text-only output", () => {
    const invocation = buildWhisperInvocation(
      { binary: "/opt/whisper/whisper-cli", model: "/models/ggml-base.en.bin", threads: 4, timeoutMs: 60_000 },
      "/inbox/note/audio.m4a",
    );

    expect(invocation.command).toBe("/opt/whisper/whisper-cli");
    expect(invocation.args).toEqual([
      "-m", "/models/ggml-base.en.bin",
      "-f", "/inbox/note/audio.m4a",
      "-t", "4",
      "-l", "en",
      "-nt", "-np", "-nf",
    ]);
  });

  it("puts the wrapper in front of the binary when a wrapper is given", () => {
    const invocation = buildWhisperInvocation(
      {
        binary: "/opt/whisper/whisper-cli",
        model: "/models/ggml-base.en.bin",
        threads: 2,
        timeoutMs: 60_000,
        wrapper: systemdMemoryCpuWrapper({ memoryMax: "1G", cpuQuota: "200%" }),
      },
      "/a.m4a",
    );

    expect(invocation.command).toBe("systemd-run");
    expect(invocation.args.slice(0, 8)).toEqual([
      "--user", "--scope", "--quiet",
      "-p", "MemoryMax=1G",
      "-p", "MemorySwapMax=0",
      "-p",
    ]);
    expect(invocation.args).toContain("CPUQuota=200%");
    const separatorIndex = invocation.args.indexOf("--");
    expect(invocation.args[separatorIndex + 1]).toBe("/opt/whisper/whisper-cli");
    expect(invocation.args[separatorIndex + 2]).toBe("-m");
  });
});

describe("createWhisperTranscriber", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "whim-whisper-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const fakeBinary = (script: string): string => {
    const path = join(root, "fake-whisper-cli");
    writeFileSync(path, `#!/bin/sh\n${script}\n`, "utf8");
    chmodSync(path, 0o755);
    return path;
  };

  const fakeFfmpeg = (): string => {
    const path = join(root, "fake-ffmpeg");
    writeFileSync(path, `#!/bin/sh\nfor arg in "$@"; do out="$arg"; done\nprintf 'RIFF' > "$out"\n`, "utf8");
    chmodSync(path, 0o755);
    return path;
  };

  it("returns the trimmed transcript the binary prints", async () => {
    const transcriber = createWhisperTranscriber({
      binary: fakeBinary('echo "  Book the dentist.  "'),
      model: "unused.bin",
      ffmpegBinary: fakeFfmpeg(),
      threads: 1,
      timeoutMs: 10_000,
    });

    expect(await transcriber.transcribe(join(root, "audio.m4a"))).toBe("Book the dentist.");
  });

  it("says no speech was found when the binary prints nothing", async () => {
    const transcriber = createWhisperTranscriber({
      binary: fakeBinary("true"),
      model: "unused.bin",
      ffmpegBinary: fakeFfmpeg(),
      threads: 1,
      timeoutMs: 10_000,
    });

    expect(await transcriber.transcribe(join(root, "audio.m4a"))).toBe("(no speech detected)");
  });

  it("fails when the binary exits non-zero, so the queue retries", async () => {
    const transcriber = createWhisperTranscriber({
      binary: fakeBinary("exit 3"),
      model: "unused.bin",
      ffmpegBinary: fakeFfmpeg(),
      threads: 1,
      timeoutMs: 10_000,
    });

    await expect(transcriber.transcribe(join(root, "audio.m4a"))).rejects.toThrow(/whisper-cli failed/);
  });
});

describe("createWhisperTranscriber audio conversion", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "whim-convert-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const fakeTool = (name: string, script: string): string => {
    const path = join(root, name);
    writeFileSync(path, `#!/bin/sh\n${script}\n`, "utf8");
    chmodSync(path, 0o755);
    return path;
  };

  it("converts the m4a to a 16 kHz mono wav with ffmpeg and gives whisper-cli the wav", async () => {
    const noteDirectory = join(root, "note");
    mkdirSync(noteDirectory);
    const audioPath = join(noteDirectory, "audio.m4a");
    writeFileSync(audioPath, "m4a bytes", "utf8");
    const ffmpegLog = join(root, "ffmpeg-args");
    const whisperLog = join(root, "whisper-args");
    const transcriber = createWhisperTranscriber({
      binary: fakeTool("whisper-cli", `printf '%s\\n' "$@" > '${whisperLog}'\necho "Book the dentist."`),
      model: "unused.bin",
      threads: 1,
      timeoutMs: 10_000,
      ffmpegBinary: fakeTool(
        "ffmpeg",
        `printf '%s\\n' "$@" > '${ffmpegLog}'\nfor arg in "$@"; do out="$arg"; done\nprintf 'RIFF' > "$out"`,
      ),
    });

    expect(await transcriber.transcribe(audioPath)).toBe("Book the dentist.");

    const ffmpegArgs = readFileSync(ffmpegLog, "utf8").trim().split("\n");
    expect(ffmpegArgs.slice(0, 2)).toEqual(["-i", audioPath]);
    expect(ffmpegArgs).toEqual(expect.arrayContaining(["-ar", "16000", "-ac", "1"]));
    const whisperArgs = readFileSync(whisperLog, "utf8").trim().split("\n");
    const inputWav = whisperArgs[whisperArgs.indexOf("-f") + 1];
    expect(inputWav.endsWith(".wav")).toBe(true);
    expect(existsSync(inputWav)).toBe(false);
    expect(existsSync(audioPath)).toBe(true);
  });

  it("runs ffmpeg under the same wrapper as whisper-cli", async () => {
    const audioPath = join(root, "audio.m4a");
    writeFileSync(audioPath, "m4a bytes", "utf8");
    const wrapperLog = join(root, "wrapper-args");
    const wrapper = fakeTool("wrap", `printf '%s\\n' "$@" >> '${wrapperLog}'\nexec "$@"`);
    const transcriber = createWhisperTranscriber({
      binary: fakeTool("whisper-cli", "echo hi"),
      model: "unused.bin",
      threads: 1,
      timeoutMs: 10_000,
      ffmpegBinary: fakeTool("ffmpeg", `for arg in "$@"; do out="$arg"; done\nprintf 'RIFF' > "$out"`),
      wrapper: { command: wrapper, args: [] },
    });

    await transcriber.transcribe(audioPath);

    expect(readFileSync(wrapperLog, "utf8")).toContain(join(root, "ffmpeg"));
  });

  it("fails and does not run whisper-cli when ffmpeg exits non-zero", async () => {
    const audioPath = join(root, "audio.m4a");
    writeFileSync(audioPath, "m4a bytes", "utf8");
    const whisperRan = join(root, "whisper-ran");
    const transcriber = createWhisperTranscriber({
      binary: fakeTool("whisper-cli", `touch '${whisperRan}'`),
      model: "unused.bin",
      threads: 1,
      timeoutMs: 10_000,
      ffmpegBinary: fakeTool("ffmpeg", "exit 1"),
    });

    await expect(transcriber.transcribe(audioPath)).rejects.toThrow(/ffmpeg failed/);
    expect(existsSync(whisperRan)).toBe(false);
  });
});
