import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export function createSupabaseClient(url: string, serviceRoleKey: string): SupabaseClient {
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false },
  });
}

export async function nextSequence(client: SupabaseClient, dateString: string): Promise<number> {
  const { data, error } = await client.rpc("next_quick_capture_sequence", { p_date: dateString });

  if (error) {
    throw new Error(`failed to get next capture sequence: ${error.message}`);
  }

  return data as number;
}

export async function recordCaptureEvent(
  client: SupabaseClient,
  event: { capture_type: string; vault: string; repo?: string; filename: string; sequence: number },
): Promise<void> {
  const { error } = await client.from("quick_capture_events").insert({
    capture_type: event.capture_type,
    vault: event.vault,
    repo: event.repo ?? null,
    filename: event.filename,
    sequence: event.sequence,
  });

  if (error) {
    throw new Error(`failed to record capture event: ${error.message}`);
  }
}
