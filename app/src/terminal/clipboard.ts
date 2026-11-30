import { base64ToBytes } from "../backend/base64";

/** Reserve the position of each clipboard read before subsequent keystrokes arrive. */
export class InputQueue {
  private tail = Promise.resolve();
  constructor(private readonly failed: (error: unknown) => void) {}

  run(action: () => void | Promise<void>) {
    this.tail = this.tail.then(action).catch(this.failed);
  }

  read(read: () => Promise<string>, deliver: (text: string) => void | Promise<void>) {
    // Snapshot now, even if earlier pastes are still waiting for delivery.
    const snapshot = read().then(text => ({ text }), error => ({ error }));
    this.run(async () => {
      const result = await snapshot;
      if ("error" in result) throw result.error;
      await deliver(result.text);
    });
  }
}

export function oscClipboardText(payload: string): string | undefined {
  const split = payload.indexOf(";");
  if (split < 0 || !["", "c"].includes(payload.slice(0, split))) return;
  const data = payload.slice(split + 1);
  if (!data || data === "?" || data.length > 1_400_000) return;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(base64ToBytes(data)); }
  catch { return; }
}
