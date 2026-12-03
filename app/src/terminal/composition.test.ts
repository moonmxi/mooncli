// @vitest-environment jsdom
import { expect, it } from "vitest";
import { guardComposition } from "./composition";

it("同一次上屏只写入一次，新的语音手势和重复粘贴可提交相同文本", () => {
  const host = document.createElement("div");
  const ime = guardComposition(host, () => {});
  const text = "这是一句语音输入。";
  host.dispatchEvent(new CompositionEvent("compositionend", { data: text }));
  expect(ime.acceptTerminal(text)).toBe(true);
  expect(ime.acceptTerminal(text)).toBe(false);
  host.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", code: "AltRight" }));
  host.dispatchEvent(new CompositionEvent("compositionend", { data: text }));
  expect(ime.acceptTerminal(text)).toBe(true);
  expect(ime.acceptPaste(text, true)).toBe(true);
  expect(ime.acceptPaste(text, true)).toBe(true);
  ime.dispose();
});
