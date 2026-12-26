// Checks on the connected emulator that a call rings (`ring`) and can be answered (`answer`),
// once opens.sh has put the site on screen. The browser really hands the app a notification here: the
// page shows the one that sw.js would.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", maxBuffer: 64e6, timeout: 30_000 });
const shell = (...args) => adb("shell", ...args);
mkdirSync("screens", { recursive: true });
const picture = (name) => writeFileSync(`screens/${name}.png`, execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 64e6 }));

const failures = [];
const lines = (text, pattern) => text.split("\n").filter((l) => pattern.test(l)).slice(-40).map((l) => l.slice(0, 300)).join("\n");
/** What the phone made of it. */
async function explain() {
  console.error("the page is at", await inPage("location.href").catch((e) => e.message));
  console.error(lines(adb("logcat", "-b", "events", "-d", "-t", "4000"), /notification_(enqueue|cancel|alert|canceled).*(kaisha|chrome)/));
  console.error(lines(adb("logcat", "-d", "-t", "6000"), /ActivityTaskManager: START|TWALauncher|NotificationService|cr_.*(Twa|Custom|Notif)/));
  console.error(lines(shell("dumpsys", "notification", "--noredact"), /NotificationRecord\(.*(kaisha|chrome)|fullScreenIntent=P|flags=.*INSISTENT/));
  console.error(lines(shell("dumpsys", "activity", "activities"), /topResumedActivity|mLastPausedActivity/));
  console.error(lines(shell("dumpsys", "power"), /mWakefulness=/));
  console.error(lines(shell("cmd", "appops", "get", "work.kaisha.app"), /FULL_SCREEN|POST_NOTIF/));
  console.error(lines(adb("logcat", "-d", "-t", "3000"), /AndroidRuntime|kaisha|TrustedWeb|TWAClient|OriginVerifier|fullscreen|FullScreen|Full screen/i));
}

async function until(what, check, seconds = 20) {
  for (const end = Date.now() + seconds * 1000; ; await sleep(500)) {
    const found = await check();
    if (found) return console.log(`ok   ${what}`), found;
    if (Date.now() < end) continue;
    failures.push(what);
    picture(`failed-${failures.length}`);
    console.error(`FAIL ${what}`);
    return await explain(), null;
  }
}

/** Runs something in the page. */
async function inPage(expression) {
  const pages = await (await fetch("http://127.0.0.1:9333/json")).json();
  const page = pages.find((p) => p.type === "page" && p.url.startsWith("https://kaisha.work/"));
  if (!page) return null;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = reject)));
  const answer = new Promise((resolve) => (socket.onmessage = (e) => resolve(JSON.parse(e.data))));
  socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
  // A page that waits for an answer to a question would keep us here forever.
  const { result } = await Promise.race([answer, sleep(5000, {})]);
  socket.close();
  if (result?.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result?.result?.value;
}
const call = (who) =>
  inPage(`navigator.serviceWorker.ready.then((r) => r.showNotification(${JSON.stringify(who)}, {
    body: "📞 Started a call", tag: "call:abc123", data: { url: "/#/c/abc123", callId: "none" }, requireInteraction: true,
    actions: [{ action: "answer", title: "Answer" }, { action: "decline", title: "Decline" }] })).then(() => "shown")`);

const isOnTop = (activity) => shell("dumpsys", "activity", "activities").includes(`topResumedActivity=ActivityRecord`) && new RegExp(`topResumedActivity=.*${activity}`).test(shell("dumpsys", "activity", "activities"));
const isRinging = () => /NotificationRecord\(.*pkg=work\.kaisha\.app[^\n]*channel=calls/.test(shell("dumpsys", "notification", "--noredact"));
async function tap(text) {
  const found = await until(`there's a button "${text}"`, () => {
    shell("rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml; true");
    return new RegExp(`text="${text}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`).exec(shell("cat /sdcard/ui.xml || true"));
  });
  if (!found) return;
  const [, x1, y1, x2, y2] = found;
  shell("input", "tap", String((+x1 + +x2) / 2), String((+y1 + +y2) / 2));
}

adb("logcat", "-G", "16M");
// Without Chrome's welcome screens, which would be in the way.
shell("am", "set-debug-app", "--persistent", "com.android.chrome");
shell("echo '_ --disable-fre --no-first-run --no-default-browser-check' > /data/local/tmp/chrome-command-line");
shell("am", "force-stop", "com.android.chrome");
shell("pm", "grant", "work.kaisha.app", "android.permission.POST_NOTIFICATIONS");
adb("forward", "tcp:9333", "localabstract:chrome_devtools_remote");
let tries = 0;
await until("the page is there", () => {
  // A phone that has only just started may go back to its home screen.
  if (tries++ % 20 === 0) shell("am", "start", "-W", "-n", "work.kaisha.app/.LauncherActivity");
  return inPage("navigator.serviceWorker.ready.then(() => true)").catch(() => null);
}, 60);
await until("the site may notify", () => inPage("void Notification.requestPermission(), Notification.permission === 'granted'"), 30);

const stopCall = () => inPage(`navigator.serviceWorker.ready.then((r) => r.getNotifications({ tag: "call:abc123" })).then((all) => all.forEach((n) => n.close()))`);

if (process.argv[2] === "ring") {
  shell("input", "keyevent", "KEYCODE_WAKEUP");
  shell("wm", "dismiss-keyguard");
  shell("input", "keyevent", "KEYCODE_HOME");
  await sleep(1500);
  await call("Ben");
  await until("it rings over another app", isRinging, 10);
  // Android 14 often drops the first one after an install, and then we post it again.
  console.log(`     Android dropped it ${adb("logcat", "-d").split("Cannot fix notification").length - 1} times`);
  await sleep(1000);
  picture("in-use");
  await stopCall();
  await until("it stops when it's answered elsewhere", () => !isRinging());
}

if (process.argv[2] === "answer") {
  shell("input", "keyevent", "KEYCODE_SLEEP");
  await sleep(2000);
  await call("Ana");
  await until("a locked phone shows who's calling", () => isOnTop("RingActivity"));
  await until("it rings", isRinging);
  await sleep(1000);
  picture("locked");
  await tap("Decline");
  await until("declining stops it", () => !isRinging() && !isOnTop("RingActivity"));

  shell("input", "keyevent", "KEYCODE_SLEEP");
  await sleep(2000);
  await call("Cat");
  await until("it rings again", () => isOnTop("RingActivity"));
  await tap("Answer");
  await until("answering opens the site", () => isOnTop("com.android.chrome"));
  await until("in that conversation", async () => (await inPage("location.hash")) === "#/c/abc123/answer", 10);
  await until("and stops the ringing", () => !isRinging());
  await sleep(2000);
  picture("answered");
}

if (failures.length) {
  writeFileSync("screens/phone.log", adb("logcat", "-d", "-b", "all"));
  console.error(`${failures.length} failed`);
  process.exit(1);
}
