// Some IMEs deliver a complete rewrite as a second insertion without a replacement range.
function isRevision(raw: string, next: string) {
  const normalize = (s: string) => s.replace(/[\p{P}\s]/gu, "").toLowerCase();
  const a = normalize(raw);
  const b = normalize(next);
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.max(a.length,b.length) > 2 * Math.min(a.length,b.length)) return false;
  const pairs = new Set<string>();
  for (let i = 1; i < a.length; i++) pairs.add(a.slice(i - 1, i + 1));
  let common = 0;
  for (let i = 1; i < b.length; i++) if (pairs.delete(b.slice(i - 1, i + 1))) common++;
  return common >= 0.55 * (b.length - 1);
}

/** Own IME commits before xterm can schedule a second read of the hidden textarea. */
export function guardComposition(host: HTMLElement, insert: (text: string) => void) {
  const area = host.querySelector("textarea");
  const preview = host.querySelector<HTMLElement>(".composition-view");
  const abort = new AbortController();
  const options = { capture: true, signal: abort.signal };
  let composing = false;
  let processKey = false;
  let committed = "";
  let pasted = false;
  let timer: ReturnType<typeof setTimeout>;

  let draft = "";
  let voice = false;
  let voiceExpiry: ReturnType<typeof setTimeout>;
  let settle: ReturnType<typeof setTimeout>;
  function flush() {
    clearTimeout(settle);
    const text = draft;
    draft = "";
    clearTimeout(voiceExpiry);
    voice = false;
    if (!text) return;
    finish();
    insert(text);
  }
  function stage(text: string, replacement = false) {
    if (draft && !replacement && !isRevision(draft, text)) flush();
    if (!draft && !voice && (text.length < 6 || !/\p{Script=Han}/u.test(text))) {
      insert(text);
      if (area) area.value = "";
      return;
    }
    draft = text;
    if (area && area.value !== text) area.value = text;
    show(text);
    clearTimeout(settle);
    settle = setTimeout(flush, 2000);
  }
  function reset() {
    clearTimeout(timer);
    committed = "";
    pasted = false;
    processKey = false;
  }
  function remember(text: string, paste = false) {
    reset();
    committed = text;
    pasted = paste;
    timer = setTimeout(reset, 750);
  }
  function finish() {
    composing = false;
    preview?.classList.remove("active");
    if (preview) preview.textContent = "";
    if (area) area.value = "";
  }
  host.addEventListener("keydown", e => {
    if (e.code === "AltRight" && !e.repeat) {
      flush();
      voice = true;
      voiceExpiry = setTimeout(() => { voice = false; }, 60000);
    }
    if (e.keyCode === 229 || composing || e.isComposing) {
      processKey = true;
      e.stopPropagation();
    } else if (!["Control", "Shift", "Alt", "Meta"].includes(e.key)) {
      if (!(e.ctrlKey && e.code === "KeyV")) flush();
      reset();
    }
  }, options);
  host.addEventListener("keypress", e => {
    if (composing || processKey || e.isComposing) e.stopPropagation();
  }, options);
  host.addEventListener("compositionstart", e => {
    e.stopPropagation();
    clearTimeout(settle);
    composing = true;
    processKey = false;
    if (!pasted) reset();
  }, options);
  host.addEventListener("compositionupdate", e => {
    e.stopPropagation();
    show(e.data);
  }, options);
  function show(text: string) {
    if (!area || !preview) return;
    preview.textContent = text;
    preview.style.left = area.style.left;
    preview.style.top = area.style.top;
    preview.style.lineHeight = area.style.height;
    preview.classList.add("active");
  }
  host.addEventListener("compositionend", e => {
    e.stopPropagation();
    const active = composing;
    const replaced = !!draft && area?.value === e.data && draft !== e.data;
    finish();
    if (!e.data || (!active && committed === e.data)) {
      if (draft) stage(draft);
      return;
    }
    if (!pasted || committed !== e.data || draft) stage(e.data, replaced);
    remember(e.data);
  }, options);
  host.addEventListener("input", event => {
    const e = event as InputEvent;
    if (composing || e.isComposing) {
      e.stopPropagation();
      return;
    }
    if (draft && area && (e.inputType.startsWith("delete") || e.inputType === "insertReplacementText")) {
      e.stopPropagation();
      if (area.value) stage(area.value, true);
      else { draft = ""; finish(); }
      reset();
      return;
    }
    if (!e.data || !["insertText", "insertReplacementText", "insertFromComposition"].includes(e.inputType)) return;
    if (committed === e.data) {
      e.stopPropagation();
      if (area) area.value = draft;
      return;
    }
    if (processKey || e.inputType !== "insertText" || e.data.length > 1) {
      e.stopPropagation();
      stage(e.data, !!draft && area?.value === e.data);
      remember(e.data);
    }
  }, options);
  host.addEventListener("blur", () => {
    flush();
    reset();
    finish();
  }, options);
  return {
    acceptPaste(text: string, explicit = false) {
      if ((voice && !draft) || (draft && draft !== text && isRevision(draft, text))) {
        stage(text, !!draft);
        remember(text, true);
        return false;
      }
      flush();
      if (!explicit && !pasted && committed === text) return false;
      remember(text, true);
      return true;
    },
    dispose() {
      clearTimeout(settle);
      clearTimeout(voiceExpiry);
      abort.abort();
      reset();
      finish();
    },
  };
}
