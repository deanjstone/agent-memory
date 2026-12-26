// A stand-in for the deployed runtime directory, for tests that run a
// scripts/ entrypoint for real.
//
// deploy.sh installs `dist/scripts/*.js` flat into RUNTIME_DIR/scripts/, next
// to the src/utils modules the tsconfig.shared.json build compiles into that
// same directory, and the scripts load RUNTIME_DIR/.env. In the source tree
// those shared modules are not siblings of the scripts, so a script cannot run
// from scripts/ directly. This lays the same sources out flat (scripts plus
// every file tsconfig.shared.json compiles) and runs them with tsx, so a script
// importing a module the shared build does not ship fails here, not on a
// machine.
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const PACKAGE_ROOT = path.resolve(__dirname, "../..");

export interface FlatRuntime {
  readonly dir: string;
  writeEnvFile(contents: string): Promise<void>;
  run(script: string, env: Record<string, string | undefined>): Promise<{ stdout: string; stderr: string }>;
  remove(): Promise<void>;
}

async function sharedSources(): Promise<string[]> {
  const config = JSON.parse(await readFile(path.join(PACKAGE_ROOT, "tsconfig.shared.json"), "utf8")) as {
    include: string[];
  };
  return config.include;
}

export async function createFlatRuntime(): Promise<FlatRuntime> {
  // Inside the package, so the scripts' bare imports (@supabase/supabase-js)
  // resolve through its node_modules the way the runtime's own install does.
  const dir = await mkdtemp(path.join(PACKAGE_ROOT, ".tmp-runtime-"));
  const scriptsDir = path.join(dir, "scripts");
  await mkdir(scriptsDir);

  const scripts = (await readdir(path.join(PACKAGE_ROOT, "scripts"))).filter((f) => f.endsWith(".ts"));
  const sources = [...scripts.map((f) => path.join("scripts", f)), ...(await sharedSources())];
  for (const source of sources) {
    await copyFile(path.join(PACKAGE_ROOT, source), path.join(scriptsDir, path.basename(source)));
  }

  return {
    dir,
    writeEnvFile: (contents) => writeFile(path.join(dir, ".env"), contents),
    run: (script, env) =>
      execFileAsync(path.join(PACKAGE_ROOT, "node_modules", ".bin", "tsx"), [path.join(scriptsDir, script)], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, ...env },
      }),
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}
