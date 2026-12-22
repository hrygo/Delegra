import type { Db } from "@paperclipai/db";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import type { StorageService } from "../storage/types.js";
import { createEmployeeDeliverables } from "./employee-deliverables.js";

const id = "12345678-abcd-4123-8888-123456789012";

function fixture() {
  const bytes = Buffer.from("1+1=2\n");
  const row = { id, filename: "answer.txt", size: bytes.length, key: "key",
    sha256: createHash("sha256").update(bytes).digest("hex") };
  const select = vi.fn(() => ({ from: () => ({ innerJoin: () => ({ where: async () => [row] }) }) }));
  const getObject = vi.fn(async () => ({ stream: Readable.from([bytes]) }));
  const read = createEmployeeDeliverables({ select } as unknown as Db, { getObject } as unknown as StorageService);
  return { read, select, getObject, bytes };
}

it.each([
  { kind: "attachment", ref: id },
  { kind: "file", ref: "deliverable:" + id },
  { kind: "file", ref: "attachment:" + id },
])(
  "lists and downloads the declared file for $kind ($ref)", async artifact => {
    const { read, getObject, bytes } = fixture();
    const result = { artifacts: [artifact] };
    expect(await read("org", "run", result)).toMatchObject([{ id, label: "answer.txt", byteSize: 6, downloadable: true }]);
    expect(getObject).not.toHaveBeenCalled();
    expect(await read("org", "run", result, id.toUpperCase())).toMatchObject([{ id, contentBase64: bytes.toString("base64") }]);
  },
);

it("rejects unrelated IDs, text references and undeclared downloads before querying attachments", async () => {
  const { read, select } = fixture();
  const unrelated = { summary: id, evidence: [{ ref: id }], artifacts: [{ ref: id }, { kind: "file", ref: id }] };
  expect(await read("org", "run", unrelated)).toEqual([]);
  expect(await read("org", "run", { evidence: [{ ref: "attachment:" + id }] })).toEqual([]);
  expect(await read("org", "run", { artifacts: [{ ref: "attachment:" + id + "/extra" }] })).toEqual([]);
  expect(await read("org", "run", { artifacts: [{ kind: "attachment", ref: id }] }, "other")).toEqual([]);
  expect(select).not.toHaveBeenCalled();
});
