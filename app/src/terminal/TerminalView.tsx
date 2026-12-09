// 一个标签页里的终端。行为见 docs/02 §5（渲染）和 docs/05 §3–§5（选择、复制、粘贴）。
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type IMarker, type ITerminalOptions } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { base64ToBytes } from "../backend/base64";
import { NO_PWSH, type Backend, type SessionMsg } from "../backend/types";
import { ShellMissing } from "../components/ShellMissing";
import { isAppShortcut, type KeyContext } from "../shortcuts";
import { clamp, effectiveFontSize, LIMITS, useSettings, type AppSettings } from "../state/settings";
import { newTabId, useStore } from "../state/store";
import { useUi } from "../state/ui";
import { xtermTheme, type Theme } from "../theme/theme";
import { CommandBlocks } from "./blocks";
import { FindBar } from "./FindBar";
import { readRemoteFrame, readRemoteUsage } from "../agent/remote";
import { guardComposition } from "./composition";
import { InputQueue, oscClipboardText } from "./clipboard";
import { RemoteInput } from "./remoteInput";

interface TermEntry {
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  blocks: CommandBlocks;
  /** 输入行从哪开始：收到提示符结束标记（133;B）时光标的位置；命令开始执行后清掉 */
  input?: { marker: IMarker; x: number };
}

const terminals = new Map<string, TermEntry>();
export const getTerminal = (id: string) => terminals.get(id);

/** pwsh 送来的补全结果（私有消息 completions），补全面板订阅 */
type CompletionsListener = (id: string, data: unknown) => void;
const completionListeners = new Set<CompletionsListener>();
export function onCompletions(fn: CompletionsListener): () => void {
  completionListeners.add(fn);
  return () => completionListeners.delete(fn);
}

/**
 * 从屏幕上读出当前输入行：从提示符结束的位置读到光标（docs/04 §4 常驻面板）。
 * line 是整行（含光标后面的字，可能混进 PSReadLine 的灰色联想），cursor 是光标在 line 里的下标。
 * 不在提示符上时返回 null。
 */
export function readInput(id: string): { line: string; cursor: number } | null {
  const t = terminals.get(id);
  if (!t?.input || t.input.marker.isDisposed) return null;
  const buf = t.term.buffer.active;
  if (buf.type === "alternate") return null;
  const startY = t.input.marker.line;
  const curY = buf.baseY + buf.cursorY;
  if (curY < startY || curY - startY > 50) return null;
  let line = "";
  let cursor = 0;
  for (let y = startY; y <= buf.length - 1; y++) {
    const row = buf.getLine(y);
    if (!row) break;
    if (y > startY && !row.isWrapped && y > curY) break;
    const from = y === startY ? t.input.x : 0;
    if (y === curY) cursor = line.length + row.translateToString(false, from, buf.cursorX).length;
    line += row.translateToString(false, from);
    if (y >= curY && !buf.getLine(y + 1)?.isWrapped) break;
  }
  line = line.replace(/\s+$/, "");
  return { line, cursor: Math.min(cursor, line.length) };
}

/** 光标在屏幕上的位置（像素），补全面板贴着它弹出 */
export function cursorPoint(id: string): { x: number; y: number; lineHeight: number } | null {
  const t = terminals.get(id);
  const screen = t?.term.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
  if (!t || !screen) return null;
  const cw = screen.width / t.term.cols;
  const ch = screen.height / t.term.rows;
  return { x: screen.left + t.term.buffer.active.cursorX * cw, y: screen.top + (t.term.buffer.active.cursorY + 1) * ch, lineHeight: ch };
}

/**
 * 重画所有终端的字形。WebGL 渲染器的字形贴图是各终端共用的（字体、字号相同时），
 * 一个终端清空贴图后，其它终端手里的字形位置就失效了，切回去会看到乱码。
 * 所以任何一个终端清贴图，都要让全部终端重新生成一遍。
 */
export function redrawAll() {
  for (const { term } of terminals.values()) redraw(term);
}

function redraw(term: Terminal) {
  try {
    term.clearTextureAtlas();
  } catch {
    // 默认渲染器没有贴图
  }
  term.refresh(0, term.rows - 1);
}

/** 快捷键归属要看的状态：在不在全屏程序里、是不是本机提示符（shortcuts.ts 的 scope） */
export function keyContext(id: string | undefined): KeyContext {
  const tab = useStore.getState().tabs.find((t) => t.id === id);
  return { altScreen: tab?.shellState === "altScreen", atPrompt: tab?.shellState === "prompt" && !tab.remote };
}

/** 去掉每行末尾的空格（终端用空格填满整行，复制出来很难看） */
export function cleanCopy(text: string, trim = true): string {
  return trim ? text.replace(/[ \t]+$/gm, "") : text;
}

/** 终端选项：都来自设置。背景图打开时终端底色变透明（只把透明度设为 0，颜色保留给对比度计算用）。 */
export function terminalOptions(s: AppSettings, theme: Theme, transparent: boolean): ITerminalOptions {
  const t = xtermTheme(theme);
  return {
    fontFamily: s.font.family,
    fontSize: effectiveFontSize(s),
    lineHeight: s.font.lineHeight,
    fontWeight: s.font.weight as ITerminalOptions["fontWeight"],
    fontWeightBold: s.font.weightBold as ITerminalOptions["fontWeightBold"],
    cursorStyle: s.terminal.cursorStyle,
    cursorBlink: s.terminal.cursorBlink,
    scrollback: s.terminal.scrollback,
    minimumContrastRatio: s.terminal.minimumContrastRatio,
    smoothScrollDuration: s.terminal.smoothScrollMs,
    theme: transparent ? { ...t, background: `${theme.terminal.background.slice(0, 7)}00` } : t,
  };
}

interface Props {
  id: string;
  /** 这个终端所在的标签页正显示着，且焦点在它这个窗格上 */
  active: boolean;
  /** 所在的标签页正显示着（分屏时同一标签页的几个窗格都可见） */
  visible: boolean;
  /** 所在的标签页分了屏：获得焦点的窗格画个边框 */
  split: boolean;
  /** 在终端区里的位置（分屏时是一部分） */
  rect: { left: string; top: string; width: string; height: string };
  theme: Theme;
  backend: Backend;
  transparent: boolean;
}

export function TerminalView({ id, active, visible, split, rect, theme, backend, transparent }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const settings = useSettings((s) => s.settings);
  const findOpen = useUi((s) => s.findId === id);
  const liveTheme = useRef(theme);
  liveTheme.current = theme;
  const pasteDecision = useRef<((ok: boolean) => void) | undefined>(undefined);
  const [paste, setPaste] = useState<string | null>(null);
  /** 找不到 pwsh 7：这个标签页显示安装引导，不显示终端 */
  const [missing, setMissing] = useState(false);
  const live = useRef({ settings, paste });
  live.current = { settings, paste };

  useEffect(() => {
    const el = host.current!;
    const s0 = live.current.settings;
    const term = new Terminal({
      ...terminalOptions(s0, theme, transparent),
      allowTransparency: true,
      allowProposedApi: true,
      cursorInactiveStyle: "outline",
      drawBoldTextInBrightColors: false,
      rightClickSelectsWord: false,
      // 字形比格子宽时（有些字体里的箭头、符号）缩小到格子里，不压到旁边的字
      rescaleOverlappingGlyphs: true,
      // 方框线、块元素、Powerline 箭头由终端自己画，不依赖字体，对得严丝合缝
      customGlyphs: true,
      // 滚动条左边留一条窄带画命令标记和查找结果
      overviewRuler: { width: 12 },
      windowsPty: navigator.userAgent.includes("Windows") ? { backend: "conpty" } : undefined,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon());
    term.open(el);
    const syncScrollback = () => {
      const buffer = term.buffer.active;
      el.classList.toggle("has-scrollback", buffer.type === "normal" && buffer.baseY > 0);
    };
    term.onWriteParsed(syncScrollback);
    term.onResize(syncScrollback);
    term.buffer.onBufferChange(syncScrollback);
    term.onScroll(syncScrollback);
    const ime = guardComposition(el, (text) => {
      if (/[\r\n]/.test(text)) inputs.run(() => sendPaste(text));
      else if (term.modes.bracketedPasteMode && text.length > 1) term.paste(text.replaceAll("\x1b", "␛"));
      else term.input(text, true);
    });
    // 字符宽度：优先用完整的 Unicode 15 字素簇规则（组合 emoji、国旗、肤色修饰都算一个宽字符），不行就退回 Unicode 11
    try {
      term.loadAddon(new UnicodeGraphemesAddon());
    } catch {
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = "11";
    }
    try {
      const gl = new WebglAddon();
      // 显卡驱动重置、远程桌面切换时 WebGL 会丢失，退回默认渲染器
      gl.onContextLoss(() => {
        gl.dispose();
        redrawAll();
      });
      term.loadAddon(gl);
    } catch (e) {
      console.warn("mooncli: WebGL 不可用，使用默认渲染器", e);
    }
    const blocks = new CommandBlocks(
      term,
      () => {
        const c = liveTheme.current.terminal;
        return { running: c.brightBlack, ok: c.green, failed: c.red };
      },
      () => live.current.settings.terminal.commandMarks,
    );
    terminals.set(id, { term, fit, search, blocks });
    fit.fit();

    const apply = useStore.getState().apply;
    const launch = useStore.getState().tabs.find((t) => t.id === id)?.launch;
    const remoteInput = new RemoteInput(term);
    term.parser.registerOscHandler(6974, (data) => {
      const st = useStore.getState();
      if (live.current.settings.agent.enabled && st.tabs.find((t) => t.id === id)?.remote) {
        const account = readRemoteFrame(data, Math.floor(Date.now() / 1000));
        if (account) st.remoteUsage(id, account);
      }
      return true;
    });
    let quotaTimer: ReturnType<typeof setTimeout> | undefined;
    term.onWriteParsed(() => {
      const remote = useStore.getState().tabs.find((t) => t.id === id)?.remote;
      if (!remote || !live.current.settings.agent.enabled || quotaTimer !== undefined) return;
      quotaTimer = setTimeout(() => {
        quotaTimer = undefined;
        const st = useStore.getState();
        const current = st.tabs.find((t) => t.id === id)?.remote;
        if (!current || current.since !== remote.since || !live.current.settings.agent.enabled) return;
        const buf = term.buffer.active;
        const rows = Array.from({ length: term.rows }, (_, i) => buf.getLine(buf.baseY + i)?.translateToString(true) ?? "");
        const account = readRemoteUsage(rows, Math.floor(Date.now() / 1000));
        if (account) st.remoteUsage(id, account);
      }, 80);
    });
    /** 远程相关的消息：顺手维护"输入起点"，命令开始时把屏幕上的文字读出来 */
    const onRemote = (msg: SessionMsg): SessionMsg => {
      switch (msg.type) {
        case "remoteConnected":
        case "remoteCommandFinished":
          remoteInput.arm();
          break;
        case "remotePrompt":
          remoteInput.arm(true);
          break;
        case "remoteCommandStarted": {
          const text = remoteInput.take();
          backend.remoteCommand(id, msg.seq, text);
          return { ...msg, text };
        }
        case "remoteDisconnected": {
          remoteInput.disarm();
          const tab = useStore.getState().tabs.find((t) => t.id === id);
          if (msg.exitCode !== 0 && tab?.remote && useStore.getState().activeId === id) {
            useUi.getState().showNotice(`与 ${tab.remote.host} 的连接已断开${msg.exitCode !== null ? `（代码 ${msg.exitCode}）` : ""}`);
          }
          break;
        }
        default:
          break;
      }
      return msg;
    };
    // 这个终端被卸载后（关标签页、开发时热更新），旧会话迟到的消息（比如它的退出）不能再算到同一个 id 上
    const decoder = new TextDecoder();
    let alive = true;
    backend
      .create({ id, cols: term.cols, rows: term.rows, cwd: useStore.getState().tabs.find((t) => t.id === id)?.initialCwd, launch }, (msg) => {
        if (!alive) return;
        if (msg.type === "output") {
          term.write(decoder.decode(base64ToBytes(msg.data), { stream: true }), () => backend.ack(id, msg.bytes));
          return;
        }
        // 其它消息等前面的输出都画完再处理，保持先后顺序
        term.write("", () => {
          const entry = terminals.get(id);
          if (msg.type === "state" && msg.state === "prompt") {
            blocks.onPrompt();
            entry?.input?.marker.dispose();
            const marker = term.registerMarker(0);
            if (entry && marker) entry.input = { marker, x: term.buffer.active.cursorX };
          } else if (msg.type === "commandStarted") {
            blocks.onCommandStart();
            entry?.input?.marker.dispose();
            if (entry) entry.input = undefined;
          } else if (msg.type === "completions") {
            for (const fn of completionListeners) fn(id, msg.data);
          }
          else if (msg.type === "commandFinished") blocks.onCommandEnd(msg.exitCode);
          apply(id, onRemote(msg));
          if (msg.type === "exited") {
            term.write(`\r\n\x1b[90m[进程已退出，代码 ${msg.code ?? "未知"}]\x1b[0m\r\n`);
            if (launch === "installPwsh") afterInstall();
          }
        });
      })
      .catch((e) => {
        if (String(e).includes(NO_PWSH)) setMissing(true);
        else term.write(`\x1b[31m启动 shell 失败：${String(e)}\x1b[0m\r\n`);
      });

    // 安装 pwsh 7 的标签页结束后：重新检测，找到了就开一个新的 pwsh 7 标签页（安装记录留着给用户看）
    const afterInstall = () =>
      backend.shellStatus().then(
        (st) => {
          if (!st.pwsh) {
            term.write("\x1b[33m还没有找到 PowerShell 7。可以关掉这个标签页再试一次，或者到 https://aka.ms/PSWindows 下载安装包。\x1b[0m\r\n");
            return;
          }
          useUi.getState().showNotice("PowerShell 7 装好了");
          useStore.getState().addTab(newTabId());
        },
        () => {},
      );

    const inputs = new InputQueue(error => {
      if (alive) useUi.getState().showNotice("终端输入失败：" + String(error));
    });
    let inPaste = false;
    const write = (data: string) => { if (alive) backend.write(id, data); };
    term.onData((d) => {
      remoteInput.onInput(d);
      if (inPaste) write(d);
      else inputs.run(() => write(d));
    });
    term.onBinary((d) => inputs.run(() => write(d)));
    term.parser.registerOscHandler(52, payload => {
      if (live.current.settings.terminal.allowClipboardWrite && document.hasFocus() && el.contains(document.activeElement)) {
        const text = oscClipboardText(payload);
        if (text !== undefined) backend.clipboardWrite(text).catch(error => useUi.getState().showNotice("复制失败：" + String(error)));
      }
      return true;
    });

    let resizeTimer = 0;
    term.onResize(({ cols, rows }) => {
      // 拖动窗口或侧栏时防抖，避免 pwsh 反复重绘（docs/06 §1.1）
      clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => backend.resize(id, cols, rows), 50);
    });
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (el.offsetWidth > 0) fit.fit();
      });
    });
    ro.observe(el);

    // ---- 复制 ----
    // 最近一次在终端里松开鼠标的位置：鼠标选完再按 Ctrl+C，提醒卡片出现在松手的地方
    let lastPointer: { x: number; y: number; at: number } | null = null;
    const onMouseUp = (e: MouseEvent) => {
      lastPointer = { x: e.clientX, y: e.clientY, at: Date.now() };
      if (e.button === 0 && live.current.settings.terminal.copyOnSelect && term.hasSelection()) void copySelection(e.clientX, e.clientY, true);
    };
    el.addEventListener("mouseup", onMouseUp);

    /** 没有鼠标位置时，用选区末尾所在的格子算位置 */
    const selectionEndPoint = () => {
      const screen = el.querySelector(".xterm-screen")?.getBoundingClientRect();
      const sel = term.getSelectionPosition();
      if (!screen) return { x: innerWidth / 2, y: innerHeight / 3 };
      if (!sel) return { x: screen.left + screen.width / 2, y: screen.top + 24 };
      const cw = screen.width / term.cols;
      const ch = screen.height / term.rows;
      const row = clamp(sel.end.y - term.buffer.active.viewportY - 1, 0, term.rows - 1);
      return { x: screen.left + (sel.end.x - 0.5) * cw, y: screen.top + row * ch };
    };

    const copySelection = async (x?: number, y?: number, keepSelection = false) => {
      const s = live.current.settings;
      const selection = term.getSelection();
      const text = cleanCopy(selection, s.terminal.trimTrailingWhitespace);
      if (!text) return;
      try {
        await backend.clipboardWrite(text);
      } catch (error) {
        useUi.getState().showNotice("复制失败：" + String(error));
        return;
      }
      if (s.terminal.copyToast) {
        const p =
          x !== undefined && y !== undefined
            ? { x, y }
            : lastPointer && Date.now() - lastPointer.at < 15_000
              ? lastPointer
              : selectionEndPoint();
        useUi.getState().showCopyToast(p.x, p.y, text);
      }
      if (!keepSelection && term.getSelection() === selection) term.clearSelection();
    };

    const doPaste = async (text: string, explicit: boolean) => {
      if (!alive || !text) return;
      inPaste = true;
      try {
        if (!ime.acceptPaste(text, explicit)) return;
      } finally { inPaste = false; }
      await sendPaste(text);
    };
    const sendPaste = async (text: string) => {
      if (!alive) return;
      if (live.current.settings.terminal.confirmMultilinePaste && /[\r\n]/.test(text) && !term.modes.bracketedPasteMode) {
        const ok = await new Promise<boolean>(resolve => { pasteDecision.current = resolve; setPaste(text); });
        if (!ok || !alive) return;
      }
      inPaste = true;
      try {
        // Match upstream xterm's treatment of ESC within a bracketed paste.
        term.paste(term.modes.bracketedPasteMode ? text.replaceAll("\x1b", "␛") : text);
      } finally { inPaste = false; }
    };
    let nativePaste: { handled: boolean } | undefined;
    const pasteFromClipboard = () => {
      term.focus();
      const request = nativePaste = { handled: false };
      try { document.execCommand("paste"); } catch { /* the host clipboard is available below */ }
      finally { nativePaste = undefined; }
      if (!request.handled) inputs.read(() => backend.clipboardRead(), text => doPaste(text, true));
    };
    const clipboardKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.altKey || e.metaKey) return;
      const copy = e.ctrlKey && (e.code === "KeyC" || e.key.toLowerCase() === "c");
      const paste = (e.ctrlKey && (e.code === "KeyV" || e.key.toLowerCase() === "v")) ||
        (e.shiftKey && !e.ctrlKey && e.key === "Insert");
      if (!paste && !(copy && (term.hasSelection() || e.shiftKey))) return;
      e.stopPropagation();
      e.preventDefault();
      if (e.repeat) return;
      if (paste) return pasteFromClipboard();
      if (term.hasSelection()) void copySelection();
      else useUi.getState().showNotice("按住 Shift 拖选终端文字，再复制");
    };
    el.addEventListener("keydown", clipboardKey, true);
    term.attachCustomKeyEventHandler((e) =>
      e.type !== "keydown" || !isAppShortcut(e, live.current.settings.keys, keyContext(id)));

    // 其它途径的粘贴（输入法、拖放文字）也走同一套确认逻辑
    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const text = e.clipboardData?.getData("text/plain");
      const explicit = !!nativePaste;
      if (text) {
        if (nativePaste) nativePaste.handled = true;
        inputs.run(() => doPaste(text, explicit));
      } else if (!explicit) {
        inputs.read(() => backend.clipboardRead(), value => doPaste(value, false));
      }
    };
    el.addEventListener("paste", onPaste, true);

    // ---- 右键 ----
    const isSplit = () => {
      const st = useStore.getState();
      const owner = st.tabs.find((t) => t.id === id)?.paneOf ?? id;
      return !!st.tabs.find((t) => t.id === owner)?.split;
    };
    const splitHere = (dir: "row" | "column") => {
      const st = useStore.getState();
      st.focusPane(id);
      if (!st.splitPane(dir, newTabId())) useUi.getState().showNotice("一个标签页最多分 4 个窗格");
    };
    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const mode = live.current.settings.terminal.rightClick;
      // Shift+右键总是弹出菜单
      if (mode === "menu" || e.shiftKey) {
        const has = term.hasSelection();
        useUi.getState().openMenu(e.clientX, e.clientY, [
          { label: "复制", icon: "copy", hint: "Ctrl+C", disabled: !has, onSelect: () => copySelection(e.clientX, e.clientY) },
          { label: "粘贴", icon: "paste", hint: "Ctrl+V", onSelect: pasteFromClipboard },
          { label: "全选", icon: "select", onSelect: () => term.selectAll() },
          "separator",
          { label: "在输出中查找", icon: "search", hint: "Ctrl+Shift+F", onSelect: () => useUi.getState().setFind(id) },
          { label: "选中这条命令的输出", icon: "select", onSelect: () => blocks.selectOutput() },
          { label: "清除屏幕", icon: "eraser", onSelect: () => term.clear() },
          "separator",
          { label: "向右分屏", icon: "layout", onSelect: () => splitHere("row") },
          { label: "向下分屏", icon: "layout", onSelect: () => splitHere("column") },
          ...(isSplit() ? [{ label: "关闭这个窗格", icon: "close", onSelect: () => useStore.getState().closePane(id) }] : []),
        ]);
        return;
      }
      if (term.hasSelection()) copySelection(e.clientX, e.clientY);
      else pasteFromClipboard();
    };
    el.addEventListener("contextmenu", onContext, true);

    // ---- Ctrl+滚轮：只调终端字号（docs/03 §2） ----
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = e.deltaY < 0 ? 1 : -1;
      useSettings.getState().update((d) => {
        d.font.size = clamp(d.font.size + dir, LIMITS.fontSize.min, LIMITS.fontSize.max);
      });
      useUi.getState().showNotice(`终端字号 ${useSettings.getState().settings.font.size}`);
    };
    el.addEventListener("wheel", onWheel, { passive: false, capture: true });

    // 分屏时点进哪个窗格，焦点就给哪个
    const onFocusIn = () => {
      const st = useStore.getState();
      const tab = st.tabs.find((t) => t.id === id);
      const owner = tab?.paneOf ?? id;
      if (st.tabs.find((t) => t.id === owner)?.split?.focus !== id) st.focusPane(id);
    };
    el.addEventListener("focusin", onFocusIn);

    // 附带的 Nerd Font 符号字体和系统字体加载完后，重新测量字符宽度、重画字形
    const remeasure = () => {
      term.options.fontFamily = live.current.settings.font.family;
      fit.fit();
      redrawAll();
    };
    Promise.all([document.fonts?.load(`14px "mooncli Symbols"`, ""), document.fonts?.ready]).then(remeasure, remeasure);

    return () => {
      alive = false;
      ro.disconnect();
      clearTimeout(resizeTimer);
      el.removeEventListener("mouseup", onMouseUp);
      el.removeEventListener("paste", onPaste, true);
      el.removeEventListener("contextmenu", onContext, true);
      el.removeEventListener("keydown", clipboardKey, true);
      pasteDecision.current?.(false);
      pasteDecision.current = undefined;
      ime.dispose();
      clearTimeout(quotaTimer);
      el.removeEventListener("wheel", onWheel, { capture: true });
      el.removeEventListener("focusin", onFocusIn);
      blocks.dispose();
      terminals.delete(id);
      backend.close(id);
      term.dispose();
    };
    // 终端只按 id 创建一次；外观设置在下面单独更新
  }, [id]);

  // 设置或主题变了：更新终端选项（字号变化后重新算行列数）
  useEffect(() => {
    const t = terminals.get(id);
    if (!t) return;
    t.blocks.refresh();
    const opts = terminalOptions(settings, theme, transparent);
    const before = `${t.term.options.fontSize}|${t.term.options.fontFamily}|${t.term.options.lineHeight}`;
    t.term.options = opts;
    if (before !== `${opts.fontSize}|${opts.fontFamily}|${opts.lineHeight}`) {
      requestAnimationFrame(() => {
        t.fit.fit();
        redrawAll();
      });
    }
  }, [id, settings, theme, transparent]);

  useEffect(() => {
    const t = terminals.get(id);
    if (visible && t) {
      requestAnimationFrame(() => {
        t.fit.fit();
        // 后台期间别的终端可能重建过共用的字形贴图，切回来先重画一遍
        redraw(t.term);
        if (active && !useUi.getState().findId) t.term.focus();
      });
    }
  }, [id, active, visible, split, rect.width, rect.height]);

  const confirmPaste = (ok: boolean) => {
    const t = terminals.get(id);
    pasteDecision.current?.(ok);
    pasteDecision.current = undefined;
    setPaste(null);
    t?.term.focus();
  };

  return (
    <div
      className={`term-layer${visible ? " shown" : ""}${active ? " active" : ""}${split ? " split" : ""}`}
      style={{ inset: "auto", ...rect }}
      aria-hidden={!visible}
    >
      <div className="term-host" ref={host} />
      {findOpen && terminals.get(id) && (
        <FindBar
          search={terminals.get(id)!.search}
          theme={theme}
          onClose={() => {
            useUi.getState().setFind(null);
            terminals.get(id)?.term.focus();
          }}
        />
      )}
      {missing && <ShellMissing tabId={id} backend={backend} />}
      {paste !== null && <PasteConfirm text={paste} onDone={confirmPaste} />}
    </div>
  );
}

function PasteConfirm({ text, onDone }: { text: string; onDone: (ok: boolean) => void }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div
      className="paste-confirm"
      role="alertdialog"
      aria-label="确认多行粘贴"
      tabIndex={-1}
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === "Enter") onDone(true);
        if (e.key === "Escape") onDone(false);
        e.stopPropagation();
      }}
    >
      <div className="paste-head">
        <strong>将粘贴 {lines.length} 行</strong>
        <span>当前程序没有开启括号粘贴，可能会逐行执行</span>
      </div>
      <pre className="paste-preview">
        {lines.slice(0, 4).join("\n")}
        {lines.length > 4 ? "\n…" : ""}
      </pre>
      <div className="paste-actions">
        <button type="button" className="btn primary" onClick={() => onDone(true)}>
          粘贴 <kbd>Enter</kbd>
        </button>
        <button type="button" className="btn" onClick={() => onDone(false)}>
          取消 <kbd>Esc</kbd>
        </button>
      </div>
    </div>
  );
}
