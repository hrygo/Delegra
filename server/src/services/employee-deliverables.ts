import { assets, issueAttachments, type Db } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { StorageService } from "../storage/types.js";

export function createEmployeeDeliverables(db: Db, storage: StorageService) {
  return async function deliverables(orgId: string, runId: string, result: unknown, requested?: string) {
    requested = requested?.toLowerCase();
    const refs = (result as { artifacts?: unknown } | null)?.artifacts;
    if (!Array.isArray(refs) || !runId) return [];
    const ids = refs.flatMap(item => {
      if (typeof item?.ref !== "string") return [];
      // A typed attachment can carry the receipt ID without the deliverable prefix.
      const match = /^(deliverable:)?([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(item.ref);
      if (!match || (!match[1] && item.kind !== "attachment")) return [];
      return [match[2]!.toLowerCase()];
    }).slice(0, 50);
    if (!ids.length || (requested && !ids.includes(requested))) return [];
    const files = await db.select({
      id: issueAttachments.id, filename: assets.originalFilename, size: assets.byteSize,
      sha256: assets.sha256, key: assets.objectKey,
    }).from(issueAttachments).innerJoin(assets, eq(assets.id, issueAttachments.assetId))
      .where(and(eq(issueAttachments.companyId, orgId), eq(assets.companyId, orgId),
        eq(issueAttachments.originatingRunId, runId), inArray(issueAttachments.id, requested ? [requested] : ids)));
    const entries = [];
    for (const file of files) {
      if (!file.sha256 || file.size > 8 * 1024 * 1024) continue;
      const meta = { id: file.id, label: file.filename || "download", authorized: true,
        downloadable: true, byteSize: file.size, sha256: file.sha256 };
      if (!requested) {
        entries.push(meta);
        continue;
      }
      const { stream } = await storage.getObject(orgId, file.key);
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of stream) {
        total += chunk.length;
        if (total > file.size) throw new Error("Attachment size mismatch");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (total !== file.size || createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
        throw new Error("Attachment integrity check failed");
      }
      entries.push({ ...meta, contentBase64: bytes.toString("base64") });
    }
    return entries;
  };
}
