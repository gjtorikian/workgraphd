export function finalizationReceipt(metadata: Record<string, unknown>): {
  summary?: string;
  prUrl?: string;
  branch?: string;
  commit?: string;
} {
  try {
    const raw = metadata.workgraph_finalization_result;
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!value || typeof value !== "object") return {};
    let prUrl: string | undefined;
    if (typeof value.data?.prUrl === "string") {
      const url = new URL(value.data.prUrl);
      if (url.protocol === "https:" && !url.username && !url.password)
        prUrl = url.href;
    }
    return {
      summary: typeof value.summary === "string" ? value.summary : undefined,
      branch:
        typeof value.data?.branch === "string" ? value.data.branch : undefined,
      commit:
        typeof value.data?.commit === "string" ? value.data.commit : undefined,
      prUrl,
    };
  } catch {
    return {};
  }
}
