import { expect, it } from "vitest";
import { InputQueue, oscClipboardText } from "./clipboard";

it("keeps both clipboard snapshots ahead of Enter when the second read completes first", async () => {
  const out: string[] = [];
  const q = new InputQueue(error => { throw error; });
  let resolve!: (s: string) => void;
  q.read(() => new Promise<string>(r => { resolve = r; }), s => { out.push(s); });
  q.read(() => Promise.resolve("B"), s => { out.push(s); });
  q.run(() => { out.push("Enter"); });
  resolve("A");
  await new Promise<void>(r => q.run(r));
  expect(out).toEqual(["A","B","Enter"]);
});

it("decodes clipboard writes as UTF-8 and ignores queries, unrelated selections and malformed text", () => {
  expect(oscClipboardText("c;5Lit5paH")).toBe("中文");
  for (const s of ["c;?", "p;YQ==", "c;////", "c;#", "c;"+"A".repeat(1_400_001)]) {
    expect(oscClipboardText(s)).toBeUndefined();
  }
});
