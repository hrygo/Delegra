import { badRequest, HttpError } from "../../errors.js";
import type { GetObjectResult, StorageService } from "../../storage/types.js";

const MAX_PENDING_ARTIFACT_STORAGE_OPENS = 8;
let pendingStorageOpens = 0;

async function openArtifactObject(
  storage: StorageService, companyId: string, objectKey: string,
  signal: AbortSignal, limitOpens: boolean,
): Promise<GetObjectResult> {
  if (!limitOpens) return storage.getObject(companyId, objectKey, { signal });
  if (pendingStorageOpens >= MAX_PENDING_ARTIFACT_STORAGE_OPENS) {
    throw new Error("runner_api_artifact_storage_busy");
  }
  pendingStorageOpens++;
  try {
    return await storage.getObject(companyId, objectKey, { signal });
  } finally {
    // Keep the permit until storage settles, even after the caller cancels.
    pendingStorageOpens--;
  }
}

export async function readApiArtifactBytes(
  storage: StorageService, companyId: string, objectKey: string, maxBytes: number,
  requestSignal?: AbortSignal, timeoutMs = 10_000,
): Promise<Buffer> {
  if (requestSignal?.aborted) throw new Error("runner_api_artifact_read_aborted_or_timed_out");
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline;
  let object: GetObjectResult | undefined;
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      object?.stream.destroy();
      if (requestSignal?.aborted) {
        reject(new Error("runner_api_artifact_read_aborted_or_timed_out"));
      } else {
        reject(new HttpError(504,
          "Artifact storage read did not finish within " + Math.ceil(timeoutMs / 1000) + " seconds. No file was written; retry the same download.",
          { code: "artifact_storage_timeout" }));
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const chunks: Buffer[] = [];
  try {
    await Promise.race([aborted, (async () => {
      const opened = await openArtifactObject(storage, companyId, objectKey, signal, Boolean(requestSignal));
      opened.stream.on("error", () => undefined);
      if (signal.aborted) {
        opened.stream.destroy();
        return;
      }
      object = opened;
      let length = 0;
      for await (const chunk of opened.stream) {
        const bytes = Buffer.from(chunk);
        length += bytes.length;
        if (length > maxBytes) throw badRequest("Artifact exceeds API transfer limit");
        chunks.push(bytes);
      }
    })()]);
    return Buffer.concat(chunks);
  } finally {
    signal.removeEventListener("abort", onAbort);
    object?.stream.destroy();
  }
}
