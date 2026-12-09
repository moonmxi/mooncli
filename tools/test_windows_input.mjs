// Exercise the packaged WebView2 app, the runner's Windows clipboard and its actual ConPTY.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, readdir, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_OS !== "Windows")
  throw new Error("Requires an isolated Windows CI runner");

async function until(fn, description) {
  let last;
  for (let i = 0; i < 160; i++) {
    try { const result = await fn(); if (result) return result; } catch (error) { last = error; }
    await sleep(250);
  }
  throw new Error("Timeout waiting for " + description, {cause:last});
}

const dir = await mkdtemp(join(tmpdir(), "mooncli-input-"));
const ready = join(dir, "ready");
const output = join(dir, "result");
const bundle = resolve("target/release/bundle/nsis");
const installer = (await readdir(bundle)).find(name => name.endsWith(".exe"));
assert.ok(installer, "NSIS installer");
const installDir = join(dir, "install");
execFileSync(join(bundle,installer), ["/S", "/D=" + installDir], {windowsHide:true, timeout:60000});
const exe = join(installDir,"mooncli.exe");
await access(exe);
// Elevated Windows runners require an app-specific machine policy for WebView2 automation.
const policy = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
execFileSync("reg", ["add", policy, "/v", "mooncli.exe", "/t", "REG_SZ", "/d",
  "--remote-debugging-port=19222", "/f"], {windowsHide:true});
const app = spawn(exe, [], {windowsHide:true, stdio:"inherit"});
let ws;
try {
  const target = await until(async () => (await (await fetch("http://127.0.0.1:19222/json/list")).json())
    .find(t => t.type === "page" && t.url.includes("tauri.localhost")), "application WebView");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res,rej) => {ws.onopen = res; ws.onerror = rej;});
  let seq = 0;
  const pending = new Map();
  ws.onmessage = ({data}) => {
    const m = JSON.parse(data);
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const call = async (method,params) => {
    const id = ++seq;
    const reply = new Promise(resolve => pending.set(id,resolve));
    ws.send(JSON.stringify({id,method,params}));
    const msg = await reply;
    if (msg.error) throw Error(JSON.stringify(msg.error));
    return msg.result;
  };
  const evaluate = async expression => {
    const r = await call("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const enter = async () => {
    for (const type of ["keyDown","keyUp"]) await call("Input.dispatchKeyEvent",{
      type,key:"Enter",code:"Enter",windowsVirtualKeyCode:13, ...(type==="keyDown"?{text:"\r"}:{})
    });
  };
  await call("Page.bringToFront", {});
  await until(() => evaluate("!!document.querySelector('.xterm-helper-textarea') && !!document.querySelector('.sdot.s-prompt')"),"PowerShell prompt");
  await evaluate("document.querySelector('.xterm-helper-textarea').focus()");
  const psPath = p => "'" + p.replaceAll("'","''") + "'";
  const command = "[IO.File]::WriteAllText("+psPath(ready)+",'ready'); $items=@(1..3 | % { Read-Host }); [IO.File]::WriteAllLines("+psPath(output)+",[string[]]$items)";
  await call("Input.insertText",{text:command}); await enter();
  await until(async()=>{await access(ready);return true;},"PowerShell reader");
  execFileSync("pwsh",["-NoProfile","-Command","Set-Clipboard -Value '纯文本 clipboard'"],{windowsHide:true});
  for (const type of ["rawKeyDown","keyUp"]) await call("Input.dispatchKeyEvent",{
    type,modifiers:2,key:"v",code:"KeyV",windowsVirtualKeyCode:86,
  });
  await sleep(350); await enter();
  async function processInput() {
    const el=document.querySelector(".xterm-helper-textarea");
    el.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"Process",keyCode:229}));
    el.value+="语音甲";
    el.dispatchEvent(new InputEvent("input",{bubbles:true,composed:true,inputType:"insertText",data:"语音甲"}));
  }
  async function composedInput() {
    const el=document.querySelector(".xterm-helper-textarea");
    el.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true}));
    el.value+="语音乙";
    el.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true,data:"语音乙"}));
    await new Promise(r=>setTimeout(r,50));
    el.dispatchEvent(new InputEvent("input",{bubbles:true,composed:true,inputType:"insertText",data:"语音乙"}));
  }
  for (const fn of [processInput,composedInput]) {
    await evaluate("("+fn.toString()+")()");
    await sleep(120); await enter();
  }
  const result = await until(async()=> (await readFile(output,"utf8")).trimEnd(),"PTY result");
  assert.deepEqual(result.split(/\r?\n/),["纯文本 clipboard","语音甲","语音乙"]);
  console.log("WebView2 -> ConPTY: Windows clipboard and both IME commits received exactly once.");
  if (process.argv.includes("--wsl")) {
    const wslPath = path => execFileSync("wsl", ["--exec","wslpath","-u",path.replaceAll("\\","/")], {encoding:"utf8"}).trim();
    const linuxDir = wslPath(dir);
    const runCommand = async (args) => {
      await call("Page.bringToFront", {});
    await until(() => evaluate("!!document.querySelector('.sdot.s-prompt')"), "next PowerShell prompt");
      await call("Input.insertText",{text:args.map(psPath).join(" ").replace(/^/, "& ")});
      await enter();
    };
    const key = async (name, vk, modifiers=2) => {
      for (const type of ["rawKeyDown","keyUp"]) await call("Input.dispatchKeyEvent",{
        type,modifiers,key:name,code:name.length===1?"Key"+name.toUpperCase():name,windowsVirtualKeyCode:vk,
      });
    };
    const setClip = async (text) => {
      const file = join(dir,"clip.txt");
      await writeFile(file,text);
      execFileSync("pwsh",["-NoProfile","-Command","Set-Clipboard -Value ([IO.File]::ReadAllText("+psPath(file)+"))"],{windowsHide:true});
    };
    await runCommand(["wsl","--exec","python3",wslPath(resolve("tools/test_wsl_input.py")),linuxDir]);
    await until(async()=>{await access(join(dir,"raw-ready"));return true;},"WSL raw reader");
    await until(() => {
      const encoded = execFileSync("pwsh", ["-NoProfile","-Command",
        "[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw))))"],
        {encoding:"utf8",windowsHide:true});
      return Buffer.from(encoded,"base64").toString("utf8") === "WSL 复制 🌙";
    }, "WSL copy to Windows clipboard");
    const sample = "中文🌙 first\r\n" + "界🌙".repeat(1800) + "\nlast";
    await setClip(sample);
    await key("v",86); await key("V",86,10); await key("Insert",45,8);
    await evaluate("document.querySelector('.term-host').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}))");
    await enter();
    const raw = await until(async()=>await readFile(join(dir,"raw-result"),"utf8"),"WSL input bytes");
    const frame = "\x1b[200~" + sample.replace(/\r?\n/g,"\r") + "\x1b[201~";
    const expected = frame.repeat(4)+"\r";
    if (raw !== expected) {
      const at = Array.from({length:Math.max(raw.length,expected.length)},(_,i)=>i).find(i=>raw[i]!==expected[i]);
      throw Error("WSL mismatch at "+at+" lengths "+raw.length+"/"+expected.length+" prefix "+JSON.stringify(raw.slice(0,40))+" suffix "+JSON.stringify(raw.slice(-50)));
    }
    console.log("WSL2: UTF-8 OSC 52 copy, four ordered bracketed pastes and immediate Enter passed.");

    await runCommand(["wsl","--exec","bash",wslPath(resolve("tools/test_claude_input.sh")),linuxDir]);
    const screen = () => readFile(join(dir,"claude-screen"),"utf8");
    try {
      // Claude enables bracketed paste in its TUI. Wait for the prompt, not just process creation.
      await until(async()=> /shortcuts|bypass permissions|Try "|for help/i.test(await screen()),"Claude Code prompt");
      const draft = "检查 Claude Code 输入 🌙\nsecond line";
      await setClip(draft);
      await key("V",86,10);
      await sleep(300);
      async function reviseSpeech() {
        const el = document.querySelector(".xterm-helper-textarea");
        for (const data of ["嗯我们先检查这个代码吧", "我们先检查这个代码。"]) {
          el.value += data;
          el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data }));
          await new Promise(resolve => setTimeout(resolve, 180));
        }
      }
      await evaluate("(" + reviseSpeech.toString() + ")()");
      await key("g",71);
      const actual = await until(async()=>readFile(join(dir,"claude-draft"),"utf8"),"Claude Code editor export");
      assert.equal(actual.replace(/\r\n/g,"\n").replace(/\n$/,""),draft + "我们先检查这个代码。");
      console.log("Real Claude Code 2.1.269 in WSL2: clipboard and revised dictation match the unsent draft.");
    } catch (error) {
      console.error("CLI output:", (await screen().catch(()=>"")).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,"").slice(-4000));
      throw error;
    }
  }
} finally {
  execFileSync("reg", ["delete", policy, "/v", "mooncli.exe", "/f"], {windowsHide:true});
  ws?.close();
  if (app.exitCode === null) {
    const exited = new Promise(resolve => app.once("exit",resolve));
    app.kill();
    await exited;
  }
  await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
