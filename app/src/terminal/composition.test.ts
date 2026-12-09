// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { guardComposition } from "./composition";

it("整句替换、延迟回声和新一轮相同输入", () => {
  const host = document.createElement("div");
  const area = host.appendChild(document.createElement("textarea"));
  const writes: string[] = [];
  const ime = guardComposition(host, text => writes.push(text));
  const data = "你好";
  area.value = "旧内容";
  for (let i = 0; i < 2; i++) {
    area.dispatchEvent(new CompositionEvent("compositionstart"));
    area.value = data + data;
    area.dispatchEvent(new CompositionEvent("compositionend", { data }));
    area.dispatchEvent(new InputEvent("input", { inputType: "insertText", data }));
    expect(area.value).toBe("");
  }
  expect(writes).toEqual([data, data]);
  expect(ime.acceptPaste(data, true)).toBe(true);
  expect(ime.acceptPaste(data, true)).toBe(true);
  ime.dispose();
});

it("原稿、去口头词和整句重写只输出最终版本", () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const area = host.appendChild(document.createElement("textarea"));
  const writes: string[] = [];
  const ime = guardComposition(host, text => writes.push(text));
  const inject = (data: string, inputType = "insertText") => {
    area.value += data;
    area.dispatchEvent(new InputEvent("input", { inputType, data }));
  };
  inject("嗯就是我们今天先检查这个代码吧");
  vi.advanceTimersByTime(1200);
  inject("我们今天先检查这个代码。");
  expect(writes).toEqual([]);
  area.value = "请先审查代码。";
  area.dispatchEvent(new InputEvent("input", { inputType: "insertReplacementText", data: area.value }));
  area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  expect(writes).toEqual(["请先审查代码。"]);
  inject("第二句话保留原稿");
  vi.advanceTimersByTime(2100);
  expect(writes).toEqual(["请先审查代码。", "第二句话保留原稿"]);
  ime.dispose();
  vi.useRealTimers();
});
