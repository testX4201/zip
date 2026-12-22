// Names the app that will receive a key or click. Opensky uses this to tell a
// search field from a terminal or a chat. It stays on this computer.
const { setTimeout: wait } = require("node:timers/promises");
let read;
function mac() {
  const ffi = require("koffi");
  ffi.load("/System/Library/Frameworks/AppKit.framework/AppKit");
  const cf = ffi.load(
    "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
  );
  const runMode = cf.func("int CFRunLoopRunInMode(void *, double, bool)");
  const cfStr = cf.func(
    "void *CFStringCreateWithCString(void *, const char *, uint32_t)",
  );
  const defaultMode = cfStr(null, "kCFRunLoopDefaultMode", 0x08000100);
  const lib = ffi.load("/usr/lib/libobjc.A.dylib");
  const find = lib.func("void *objc_getClass(const char *)");
  const name = lib.func("void *sel_registerName(const char *)");
  const send = lib.func("objc_msgSend", "void *", ["void *", "void *"]);
  const text = lib.func("objc_msgSend", "const char *", ["void *", "void *"]);
  const number = lib.func("objc_msgSend", "int", ["void *", "void *"]);
  const pid = name("processIdentifier");
  const bundle = name("bundleURL");
  const workspace = send(find("NSWorkspace"), name("sharedWorkspace"));
  const string = (object, key) => {
    const value = object && send(object, name(key));
    return (value && text(value, name("UTF8String"))) || "";
  };
  return () => {
    // Headless Node has no AppKit run loop, so drain pending NSWorkspace
    // notifications before reading frontmostApplication.
    runMode(defaultMode, 0.002, false);
    const app = send(workspace, name("frontmostApplication"));
    const id = string(app, "bundleIdentifier");
    return id
      ? {
          id,
          name: string(app, "localizedName"),
          // The name on disk, which is the same in every language.
          file: string(send(app, bundle), "lastPathComponent"),
          pid: number(app, pid),
        }
      : null;
  };
}
function windows() {
  const ffi = require("koffi");
  const user = ffi.load("user32.dll");
  const kernel = ffi.load("kernel32.dll");
  const active = user.func("void *GetForegroundWindow()");
  const owner = user.func(
    "uint32_t GetWindowThreadProcessId(void *, _Out_ uint32_t *)",
  );
  const open = kernel.func("void *OpenProcess(uint32_t, int, uint32_t)");
  const close = kernel.func("int CloseHandle(void *)");
  const image = kernel.func(
    "int QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)",
  );
  return () => {
    const pid = [0];
    const window = active();
    if (!window || !owner(window, pid) || !pid[0]) return null;
    const process = open(0x1000, 0, pid[0]);
    if (!process) return null;
    try {
      const path = Buffer.alloc(2048);
      const size = [1024];
      if (!image(process, 0, path, size)) return null;
      const id = path
        .toString("utf16le", 0, size[0] * 2)
        .split("\\")
        .at(-1);
      return id ? { id, name: id.replace(/\.exe$/i, "") } : null;
    } finally {
      close(process);
    }
  };
}
// Which Mac window gets the keys. People can now move and click while Opensky
// works, so typing has to stop when another window takes over. The answer only
// says whether it's still the same one. It holds no title.
function macWindow() {
  const ffi = require("koffi");
  const lib = ffi.load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const create = lib.func("void *AXUIElementCreateApplication(int)");
  const copy = lib.func(
    "int AXUIElementCopyAttributeValue(void *, void *, _Out_ void **)",
  );
  const limit = lib.func("int AXUIElementSetMessagingTimeout(void *, float)");
  const equal = lib.func("bool CFEqual(void *, void *)");
  const release = lib.func("void CFRelease(void *)");
  const text = lib.func(
    "void *CFStringCreateWithCString(void *, const char *, uint32_t)",
  );
  const key = text(null, "AXFocusedWindow", 0x08000100);
  let known = null,
    number = 0;
  return (pid) => {
    const app = create(pid);
    if (!app) return 0;
    try {
      limit(app, 0.25);
      const out = [null];
      if (copy(app, key, out) || !out[0]) return 0;
      if (known && equal(known, out[0])) release(out[0]);
      else {
        if (known) release(known);
        known = out[0];
        number++;
      }
      return number;
    } finally {
      release(app);
    }
  };
}
let window;
// Null when nothing is in front. An app that won't name its window still
// counts as one target.
function frontWindow() {
  const app = frontApp("darwin");
  if (!app?.pid) return null;
  window ??= macWindow();
  return app.pid + ":" + window(app.pid);
}
// An app that is busy, often just after a click, can fail to name its window for
// a moment. That doesn't mean another window took over, so ask again briefly.
// This only reads. `expected` is the answer the caller compares with.
async function settledWindow(read, expected, delay) {
  let now = read();
  for (let i = 0; i < 6 && now?.endsWith(":0") && now !== expected; i++) {
    await delay(50);
    now = read();
  }
  return now;
}
// Null means unknown. The caller asks first in that case.
function frontApp(platform = process.platform) {
  try {
    read ??=
      platform === "darwin"
        ? mac()
        : platform === "win32"
          ? windows()
          : () => null;
    return read();
  } catch {
    return null;
  }
}
// macOS brings Opensky forward when somebody clicks in one of its windows, even
// in one that can't take the keyboard. After “Allow”, the keys would then go to
// the bar. Give them back to the app the person was in. Opensky still checks
// that it's the app from the question before it does anything.
function bringForward(pid) {
  const ffi = require("koffi");
  const lib = ffi.load("/usr/lib/libobjc.A.dylib");
  const find = lib.func("void *objc_getClass(const char *)");
  const name = lib.func("void *sel_registerName(const char *)");
  const get = lib.func("objc_msgSend", "void *", ["void *", "void *", "int"]);
  const activate = lib.func("objc_msgSend", "bool", [
    "void *",
    "void *",
    "uint64_t",
  ]);
  const app = get(
    find("NSRunningApplication"),
    name("runningApplicationWithProcessIdentifier:"),
    pid,
  );
  if (app) activate(app, name("activateWithOptions:"), 0);
}
function keepFront({
  read = frontApp,
  activate = bringForward,
  own = process.pid,
  delay = wait,
} = {}) {
  let last = null;
  const look = () => {
    const app = read();
    if (app?.pid && app.pid !== own) last = app.pid;
  };
  look();
  const timer = setInterval(look, 100);
  const stop = () => clearInterval(timer);
  return {
    stop,
    async restore(signal) {
      stop();
      // The click arrives a moment before macOS brings Opensky forward, so
      // wait until it hasn't happened for a while.
      for (let i = 0, calm = 0; i < 40 && calm < 8; i++) {
        if (signal.aborted) return;
        const forward = read()?.pid === own;
        calm = forward ? 0 : calm + 1;
        if (forward && last) activate(last);
        await delay(20);
      }
    },
  };
}
module.exports = { keepFront, frontApp, frontWindow, settledWindow };
