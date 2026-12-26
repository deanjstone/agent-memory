#!/usr/bin/env node
/**
 * sync-bidirectional.ts
 * Bidirectional delta sync between local and remote Supabase instances.
 * Uses last-write-wins (updated_at) conflict resolution.
 *
 * Env vars required:
 *   SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY        (remote)
 *   LOCAL_SUPABASE_URL + LOCAL_SUPABASE_SERVICE_ROLE_KEY  (local)
 *   SYNC_STATE_FILE  (optional, defaults to ~/.argus/memory-sync-state.json)
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { loadEnvFile } from './envFile.js';

loadEnvFile(new URL('../.env', import.meta.url));

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  LOCAL_SUPABASE_URL,
  LOCAL_SUPABASE_SERVICE_ROLE_KEY,
  SYNC_STATE_FILE,
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('ERROR: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
  process.exit(1);
}
if (!LOCAL_SUPABASE_URL || !LOCAL_SUPABASE_SERVICE_ROLE_KEY) {
  console.error('ERROR: LOCAL_SUPABASE_URL and LOCAL_SUPABASE_SERVICE_ROLE_KEY must be set');
  process.exit(1);
}

interface MemoryRecord {
  id?: number;
  key: string;
  content: string;
  tags: string[];
  embedding: number[] | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

const SYNC_SELECT = 'key, content, tags, embedding, created_at, updated_at, deleted_at';

const stateFile = SYNC_STATE_FILE
  ? SYNC_STATE_FILE.replace(/^~/, homedir())
  : join(homedir(), '.argus', 'memory-sync-state.json');

function makeClient(url: string, key: string): SupabaseClient {
  return createClient(url, key, { auth: { persistSession: false } });
}

async function checkReachable(client: SupabaseClient, label: string): Promise<boolean> {
  try {
    const { error } = await client.from('memories').select('id').limit(1);
    if (error) throw error;
    return true;
  } catch (e) {
    console.warn(`WARN: ${label} unreachable: ${(e as Error).message}`);
    return false;
  }
}

async function fetchChanges(client: SupabaseClient, since: string): Promise<MemoryRecord[]> {
  const { data, error } = await client
    .from('memories')
    .select(SYNC_SELECT)
    .gt('updated_at', since)
    .limit(5000);
  if (error) throw new Error(`fetch changes failed: ${error.message}`);
  return (data ?? []) as MemoryRecord[];
}

async function syncUpsert(client: SupabaseClient, record: MemoryRecord): Promise<void> {
  const { id, ...fields } = record;
  const { error } = await client.from('memories').upsert(fields, { onConflict: 'key' });
  if (error) throw new Error(`upsert failed for "${record.key}": ${error.message}`);
}

let lastSync = new Date(0).toISOString();
try {
  const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { lastSync?: string };
  if (state.lastSync) lastSync = state.lastSync;
} catch {
  // first run — full sync
}

const syncStart = new Date().toISOString();
console.log(`[${syncStart}] Starting sync (last sync: ${lastSync})`);

const remoteClient = makeClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const localClient = makeClient(LOCAL_SUPABASE_URL, LOCAL_SUPABASE_SERVICE_ROLE_KEY);

const [remoteOk, localOk] = await Promise.all([
  checkReachable(remoteClient, 'remote'),
  checkReachable(localClient, 'local'),
]);

if (!remoteOk || !localOk) {
  console.error('ERROR: Both instances must be reachable to sync. Aborting.');
  process.exit(1);
}

const [remoteChanges, localChanges] = await Promise.all([
  fetchChanges(remoteClient, lastSync),
  fetchChanges(localClient, lastSync),
]);

const remoteMap = new Map(remoteChanges.map((r) => [r.key, r]));
const localMap = new Map(localChanges.map((r) => [r.key, r]));
const allKeys = new Set([...remoteMap.keys(), ...localMap.keys()]);

let localToRemote = 0;
let remoteToLocal = 0;
let conflicts = 0;
let errors = 0;

for (const key of allKeys) {
  const remote = remoteMap.get(key);
  const local = localMap.get(key);

  try {
    if (remote && !local) {
      await syncUpsert(localClient, remote);
      remoteToLocal++;
    } else if (local && !remote) {
      await syncUpsert(remoteClient, local);
      localToRemote++;
    } else if (remote && local) {
      conflicts++;
      if (new Date(remote.updated_at) >= new Date(local.updated_at)) {
        await syncUpsert(localClient, remote);
        remoteToLocal++;
      } else {
        await syncUpsert(remoteClient, local);
        localToRemote++;
      }
    }
  } catch (e) {
    console.error(`ERROR syncing key "${key}": ${(e as Error).message}`);
    errors++;
  }
}

if (errors === 0) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ lastSync: syncStart }, null, 2), 'utf8');
}

const total = localToRemote + remoteToLocal;
console.log(
  `[${new Date().toISOString()}] Sync complete: ${total} record(s) synced` +
    ` (L→R: ${localToRemote}, R→L: ${remoteToLocal}, conflicts: ${conflicts}, errors: ${errors})`
);

if (errors > 0) process.exit(1);
