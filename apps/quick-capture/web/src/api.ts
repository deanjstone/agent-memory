export type CaptureType = "idea" | "task" | "bug" | "memory";
export type Vault = "cortex" | "context";
export type MemoryType =
  | "fact"
  | "preference"
  | "pattern"
  | "decision"
  | "tension"
  | "question"
  | "methodology"
  | "reference";

export interface CapturePayload {
  title: string;
  body: string;
  capture_type: CaptureType;
  /** Required for, and only sent with, memory captures. */
  candidate_type?: MemoryType;
  vault: Vault;
  repo?: string;
}

/**
 * Repo list for the optional "Repo" field. The server returns a leading
 * "none" sentinel, which maps to an empty value in the form.
 */
export async function loadRepos(): Promise<string[]> {
  const res = await fetch("/api/repos");
  const { repos } = (await res.json()) as { repos: string[] };
  return repos;
}

export class CaptureError extends Error {}

export async function postCapture(payload: CapturePayload): Promise<void> {
  const res = await fetch("/api/capture", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new CaptureError(err.error ?? "Something went wrong.");
  }
}
