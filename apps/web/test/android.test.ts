import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { UPDATE_URL, versionIn, versionOf } from "../src/android";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

describe("the Android app's version", () => {
  it("comes with the address the app opens", () => {
    expect(versionIn("?android=12")).toBe(12);
    expect(versionIn("?a=1&android=7&b=2")).toBe(7);
    expect([versionIn(""), versionIn("?android="), versionIn("?android=x"), versionIn("?notandroid=3")]).toEqual([null, null, null, null]);
  });

  it("is read from what the release workflow writes", () => {
    const written = /printf '(.*versionCode.*)' "\$GITHUB_RUN_NUMBER"/.exec(read(".github/workflows/android.yml"))![1]!;
    expect(versionOf(written.replaceAll("\\n", "\n").replace("%s", "42"))).toBe(42);
    expect(versionOf("nothing here")).toBeNull();
  });

  it("is updated by a screen the app really has", () => {
    const manifest = read("apps/android/app/src/main/AndroidManifest.xml");
    const [, scheme, app] = /scheme=([^;]+);package=([^;]+)/.exec(UPDATE_URL)!;
    expect(manifest).toContain(`android:scheme="${scheme}"`);
    expect(read("apps/android/app/build.gradle")).toContain(`applicationId = '${app}'`);
    expect(read("apps/web/public/.well-known/assetlinks.json")).toContain(`"${app}"`);
  });
});
