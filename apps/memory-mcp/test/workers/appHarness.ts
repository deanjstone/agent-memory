import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";

// What the tests that call `app.fetch` directly pass as its Env and ExecutionContext: the
// simulated bindings with the secrets a test sets, and the pool's own execution context.
export function workerEnv(vars: Partial<Env>): Env {
  return { ...env, ...vars };
}

export { createExecutionContext };
