import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadHostConfig } from "./host-config.js";
import { createMemoryWriter, memoryMcpUrl } from "./memory-mcp.js";
import { createCaptureRouter } from "./routes/capture.js";
import { createReposRouter } from "./routes/repos.js";
import { createSupabaseClient } from "./supabase.js";
import { createWebAssetsRouter } from "./web-assets.js";
import { createWhimRouter } from "./whim/receiver.js";
import { createWhimStore } from "./whim/store.js";
import { createWhimWorker } from "./whim/worker.js";
import { createWhisperTranscriber, systemdMemoryCpuWrapper } from "./whim/whisper.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const hostConfig = loadHostConfig(process.env);
const PORT = Number(process.env.PORT ?? 3850);
const CORTEX_INBOX_DIR =
  process.env.CAPTURE_INBOX_DIR ?? join(process.env.HOME ?? "", "CORTEX/00_INBOX");
const MEMORY_MCP_URL = memoryMcpUrl(process.env.MEMORY_MCP_ORIGIN, hostConfig.links);
const MEMORY_MCP_TOKEN = process.env.MEMORY_MCP_TOKEN;
const WEB_DIST_DIR = process.env.WEB_DIST_DIR ?? join(__dirname, "../../web/dist");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
}

const writeMemory = MEMORY_MCP_TOKEN
  ? createMemoryWriter({ url: MEMORY_MCP_URL, token: MEMORY_MCP_TOKEN })
  : undefined;
if (!writeMemory) {
  console.warn("quick-capture: MEMORY_MCP_TOKEN is not set, so vault context captures answer 503");
}

const supabase = createSupabaseClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const app = express();
app.use(express.json());
if (process.env.WHIM_RECEIVER_ENABLED === "1") {
  const whimBearerToken = process.env.WHIM_BEARER_TOKEN;
  const whimHmacSecret = process.env.WHIM_HMAC_SECRET;
  const whimInboxDir = process.env.WHIM_INBOX_DIR;
  const whisperBinary = process.env.WHIM_WHISPER_BIN;
  const whisperModel = process.env.WHIM_WHISPER_MODEL;
  if (!whimBearerToken || !whimHmacSecret || !whimInboxDir || !whisperBinary || !whisperModel) {
    throw new Error(
      "WHIM_RECEIVER_ENABLED=1 needs WHIM_BEARER_TOKEN, WHIM_HMAC_SECRET, WHIM_INBOX_DIR, WHIM_WHISPER_BIN and WHIM_WHISPER_MODEL",
    );
  }
  const whimStore = createWhimStore(whimInboxDir);
  app.use(
    "/api/whim",
    createWhimRouter({
      store: whimStore,
      bearerToken: whimBearerToken,
      hmacSecret: whimHmacSecret,
    }),
  );
  const whimWorker = createWhimWorker({
    store: whimStore,
    whimDir: whimInboxDir,
    cortexInboxDir: CORTEX_INBOX_DIR,
    transcriber: createWhisperTranscriber({
      binary: whisperBinary,
      ffmpegBinary: process.env.WHIM_FFMPEG_BIN ?? "ffmpeg",
      model: whisperModel,
      threads: Number(process.env.WHIM_WHISPER_THREADS ?? 4),
      timeoutMs: 15 * 60 * 1000,
      wrapper: systemdMemoryCpuWrapper({
        memoryMax: process.env.WHIM_WHISPER_MEMORY_MAX ?? "1G",
        cpuQuota: process.env.WHIM_WHISPER_CPU_QUOTA ?? "200%",
      }),
    }),
    maxAttempts: 3,
    intervalMs: 30_000,
    now: () => Date.now(),
    onError: (error) => console.error("whim worker pass failed", error),
  });
  whimWorker.start();
}
app.use("/api", createCaptureRouter({ cortexInboxDir: CORTEX_INBOX_DIR, writeMemory }, supabase));
app.use("/api", createReposRouter(hostConfig.curatedRepos));
app.use(
  createWebAssetsRouter({
    webDistDir: WEB_DIST_DIR,
    iconsDir: hostConfig.iconsDir,
    clientLinks: hostConfig.clientLinks,
  }),
);

app.listen(PORT, () => {
  console.log(`quick-capture listening on :${PORT}, cortex=${CORTEX_INBOX_DIR} context=${writeMemory ? MEMORY_MCP_URL : "unavailable"}`);
});
