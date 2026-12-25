import { readFileSync } from "node:fs";
import { z } from "zod";
import { storageClassNameSchema } from "./types.js";

// Optional installation defaults for existing environments. Workers run with a filtered environment.
export function readWorkspaceClasses(path: string): Record<string, string> {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return z.record(z.string(), storageClassNameSchema).parse(data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw error;
  }
}

const defaults = readWorkspaceClasses("/etc/delegra/kubernetes-workspace-classes.json");

export function workspaceClass(namespace: string, explicit?: string, classes = defaults) {
  return explicit ?? (Object.hasOwn(classes, namespace) ? classes[namespace] : undefined);
}
