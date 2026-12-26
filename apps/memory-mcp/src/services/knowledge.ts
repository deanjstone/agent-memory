import { createClient, SupabaseClient } from "@supabase/supabase-js";

let _client: SupabaseClient | null = null;

function getClient(): SupabaseClient {
  if (_client) return _client;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set");
  _client = createClient(url, key, { auth: { persistSession: false } });
  return _client;
}

export interface KnowledgeSummary {
  chatCount: number;
  clusterCount: number;
  recentChats: Array<{ title: string; date: string | null; source: string; summary: string | null; tags: string[] }>;
  clusters: Array<{ id: string; label: string; chatCount: number }>;
}

export async function getKnowledgeSummary(): Promise<KnowledgeSummary> {
  const client = getClient();

  const [chatsResult, clustersResult] = await Promise.all([
    client
      .from("knowledge_chats")
      .select("title, date, source, summary, tags")
      .order("date", { ascending: false })
      .limit(50),
    client
      .from("knowledge_clusters")
      .select("id, label, chat_ids"),
  ]);

  if (chatsResult.error) throw new Error(`knowledge_chats query failed: ${chatsResult.error.message}`);
  if (clustersResult.error) throw new Error(`knowledge_clusters query failed: ${clustersResult.error.message}`);

  const { count: chatCount } = await client
    .from("knowledge_chats")
    .select("id", { count: "exact", head: true });

  return {
    chatCount: chatCount ?? chatsResult.data.length,
    clusterCount: clustersResult.data.length,
    recentChats: chatsResult.data.map(r => ({
      title: r.title as string,
      date: r.date as string | null,
      source: r.source as string,
      summary: r.summary as string | null,
      tags: (r.tags as string[]) ?? [],
    })),
    clusters: clustersResult.data.map(r => ({
      id: r.id as string,
      label: r.label as string,
      chatCount: ((r.chat_ids as string[]) ?? []).length,
    })),
  };
}

export function buildKnowledgeMarkdown(summary: KnowledgeSummary): string {
  const lines: string[] = [
    "# Knowledge Graph Overview",
    "",
    `**${summary.chatCount} conversations** across **${summary.clusterCount} topic clusters**`,
    "",
  ];

  if (summary.clusters.length > 0) {
    lines.push("## Topic Clusters", "");
    for (const cluster of summary.clusters.sort((a, b) => b.chatCount - a.chatCount)) {
      lines.push(`- **${cluster.label}** — ${cluster.chatCount} conversations`);
    }
    lines.push("");
  }

  if (summary.recentChats.length > 0) {
    lines.push("## Recent Conversations", "");
    for (const chat of summary.recentChats) {
      const date = chat.date ? chat.date.slice(0, 10) : "unknown";
      const tags = chat.tags.length ? ` [${chat.tags.join(", ")}]` : "";
      lines.push(`### ${chat.title}`);
      lines.push(`_${date} · ${chat.source}${tags}_`);
      if (chat.summary) lines.push("", chat.summary);
      lines.push("");
    }
  }

  return lines.join("\n");
}
