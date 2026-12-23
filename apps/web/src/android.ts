/** Inside the Android app: which version it is, and whether there's a newer one. The site itself is always the latest. */
import { useEffect, useState } from "react";
import { z } from "zod";

const RELEASE = "https://api.github.com/repos/garthtrickett/kaisha/releases/tags/android-apk";
export const APK_URL = "https://github.com/garthtrickett/kaisha/releases/download/android-apk/kaisha.apk";
/** Opens the app's own update screen. */
export const UPDATE_URL = "intent://update#Intent;scheme=kaisha-update;package=work.kaisha.app;end";
const CHECK_EVERY_MS = 60 * 60_000;

/** The version the app passes when it opens the site. */
export const versionIn = (search: string): number | null => Number(/[?&]android=(\d+)(?:&|$)/.exec(search)?.[1]) || null;

/** The version a release says it is, in its notes. */
export const versionOf = (notes: string): number | null => Number(/^versionCode: (\d+)\s*$/m.exec(notes)?.[1]) || null;

/** Kept for this window only: the phone's browser shares its storage with the app. */
export function installedVersion(): number | null {
  const given = versionIn(location.search);
  if (given) sessionStorage.setItem("android", String(given));
  return given ?? (Number(sessionStorage.getItem("android")) || null);
}

async function isOutdated(installed: number): Promise<boolean> {
  const res = await fetch(RELEASE);
  if (!res.ok) return false;
  const latest = versionOf(z.object({ body: z.string() }).parse(await res.json()).body);
  return latest !== null && latest > installed;
}

export function useAppUpdate(): boolean {
  const [outdated, setOutdated] = useState(false);
  useEffect(() => {
    const installed = installedVersion();
    if (!installed) return;
    let checkedAt = 0;
    const check = () => {
      if (document.visibilityState !== "visible" || Date.now() - checkedAt < CHECK_EVERY_MS) return;
      checkedAt = Date.now();
      isOutdated(installed).then(setOutdated, () => {}); // offline, most likely: the next check will do
    };
    check();
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);
  return outdated;
}
