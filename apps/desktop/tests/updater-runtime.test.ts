import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_UPDATE_FEED_URL,
  BUILTIN_UPDATE_PUBLIC_KEY,
  checkTrustedFeed,
  createInstallOnQuitHandler,
  downloadPinned,
  fetchManifest,
  isAllowedGitHubReleaseRedirect,
  officialReleaseInstallerUrl,
  resolveUpdateConfig,
  shouldAutoCheckUpdates,
  verifyManifest,
  verifyPinnedInstaller,
  writeDownloadChunk,
  type UpdateManifest,
} from "../electron/updater";

const tempDirs: string[] = [];

function signedManifest(
  version: string,
  privateKey: KeyObject,
  url = officialReleaseInstallerUrl(version),
): UpdateManifest {
  const manifest: UpdateManifest = {
    version,
    url,
    sha256: "a".repeat(64),
    signature: "",
  };
  manifest.signature = sign(
    null,
    Buffer.from(`${manifest.version}\n${manifest.url}\n${manifest.sha256}`),
    privateKey,
  ).toString("base64");
  return manifest;
}

async function makeTemp(): Promise<string> {
  await mkdir(tmpdir(), { recursive: true });
  const dir = await mkdtemp(join(tmpdir(), "kreoda-desktop-updater-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    if (dirname(resolve(dir)) !== resolve(tmpdir()) ||
        !basename(dir).startsWith("kreoda-desktop-updater-")) {
      throw new Error("invalid updater-test cleanup target");
    }
    await rm(dir, { recursive: true, force: true });
  }
});

describe("desktop updater runtime", () => {
  it("uses built-in trust only for packaged Windows and requires both dev overrides", () => {
    const packaged = resolveUpdateConfig({ isPackaged: true, platform: "win32", env: {} });
    expect(packaged).toEqual({
      feedUrl: BUILTIN_UPDATE_FEED_URL,
      publicKeyPem: BUILTIN_UPDATE_PUBLIC_KEY,
      official: true,
    });
    expect(shouldAutoCheckUpdates(packaged, true)).toBe(false);
    expect(shouldAutoCheckUpdates(packaged, false)).toBe(true);
    expect(resolveUpdateConfig({ isPackaged: true, platform: "win32", env: {
      KREODA_UPDATE_FEED: "https://evil.example/feed.json",
      KREODA_UPDATE_PUBKEY: "evil key",
    } })).toEqual({
      feedUrl: BUILTIN_UPDATE_FEED_URL,
      publicKeyPem: BUILTIN_UPDATE_PUBLIC_KEY,
      official: true,
    });
    expect(resolveUpdateConfig({ isPackaged: true, platform: "darwin", env: {} })).toBeNull();
    expect(() => resolveUpdateConfig({ isPackaged: false, platform: "win32", env: {
      KREODA_UPDATE_FEED: "http://127.0.0.1:9/feed.json",
    } })).toThrow(/both/);
    expect(resolveUpdateConfig({ isPackaged: false, platform: "win32", env: {
      KREODA_UPDATE_FEED: "http://127.0.0.1:9/feed.json",
      KREODA_UPDATE_PUBKEY: "test key",
    } })).toEqual({
      feedUrl: "http://127.0.0.1:9/feed.json",
      publicKeyPem: "test key",
      official: false,
    });
  });

  it("binds official installer URLs and redirects to this release only", () => {
    const installer = officialReleaseInstallerUrl("0.1.1");
    expect(installer).toBe(
      "https://github.com/JackoPeru/Kreoda/releases/download/v0.1.1/Kreoda-Setup.exe",
    );
    expect(() => officialReleaseInstallerUrl("v0.1.1")).toThrow(/version/);
    expect(isAllowedGitHubReleaseRedirect(
      BUILTIN_UPDATE_FEED_URL,
      "https://github.com/JackoPeru/Kreoda/releases/download/v0.1.1/kreoda-update.json",
      "manifest",
    )).toBe(true);
    expect(isAllowedGitHubReleaseRedirect(
      installer,
      "https://release-assets.githubusercontent.com/github-production-release-asset/1378083099/12345678-1234-1234-1234-123456789abc?jwt=token&se=expiry",
      "installer",
    )).toBe(true);
    expect(isAllowedGitHubReleaseRedirect(
      installer,
      "https://evil.example.com/github-production-release-asset/1378083099/12345678-1234-1234-1234-123456789abc",
      "installer",
    )).toBe(false);
    expect(isAllowedGitHubReleaseRedirect(
      installer,
      "https://release-assets.githubusercontent.com/github-production-release-asset/999/12345678-1234-1234-1234-123456789abc?jwt=token",
      "installer",
    )).toBe(false);
    expect(isAllowedGitHubReleaseRedirect(
      installer,
      "http://release-assets.githubusercontent.com/github-production-release-asset/1378083099/12345678-1234-1234-1234-123456789abc?jwt=token",
      "installer",
    )).toBe(false);
  });

  it("verifies exact signed payload and rejects changed release bytes", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const manifest: UpdateManifest = {
      version: "0.1.1",
      url: officialReleaseInstallerUrl("0.1.1"),
      sha256: "a".repeat(64),
      signature: "",
    };
    manifest.signature = sign(
      null,
      Buffer.from(`${manifest.version}\n${manifest.url}\n${manifest.sha256}`),
      privateKey,
    ).toString("base64");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(verifyManifest(manifest, publicKeyPem)).toBe(true);
    expect(verifyManifest({ ...manifest, url: `${manifest.url}?evil=1` }, publicKeyPem)).toBe(false);
    expect(BUILTIN_UPDATE_PUBLIC_KEY).toContain("BEGIN PUBLIC KEY");
  });

  it("authenticates current and older manifests before reporting unavailable", async () => {
    const trusted = generateKeyPairSync("ed25519");
    const untrusted = generateKeyPairSync("ed25519");
    const publicKeyPem = trusted.publicKey.export({ type: "spki", format: "pem" }).toString();
    let manifest = signedManifest("0.1.3", trusted.privateKey);
    const server = createServer((_request, response) => response.end(JSON.stringify(manifest)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const feedUrl = `http://127.0.0.1:${address.port}/feed.json`;
    try {
      for (const version of ["0.1.3", "0.1.2"]) {
        manifest = signedManifest(version, trusted.privateKey);
        await expect(checkTrustedFeed(feedUrl, "0.1.3", publicKeyPem, { official: true })).resolves.toEqual({
          available: false,
        });

        manifest = signedManifest(version, untrusted.privateKey);
        await expect(checkTrustedFeed(feedUrl, "0.1.3", publicKeyPem, { official: true })).rejects.toThrow(
          /signature is invalid/,
        );
      }

      manifest = signedManifest("0.1.4", trusted.privateKey);
      await expect(checkTrustedFeed(feedUrl, "0.1.3", publicKeyPem, { official: true })).resolves.toEqual({
        available: true,
        manifest,
      });

      manifest = signedManifest(
        "0.1.3",
        trusted.privateKey,
        officialReleaseInstallerUrl("0.1.2"),
      );
      await expect(checkTrustedFeed(feedUrl, "0.1.3", publicKeyPem, { official: true })).rejects.toThrow(
        /official update URL does not match signed release version/,
      );
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error);
        else resolve();
      }));
    }
  });

  it("removes a partial download when its digest does not match", async () => {
    const server = createServer((_request, response) => response.end("partial installer"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const dir = await makeTemp();
    const manifest: UpdateManifest = {
      version: "0.1.1",
      url: `http://127.0.0.1:${address.port}/Kreoda-Setup.exe`,
      sha256: "0".repeat(64),
      signature: "unused in downloader test",
    };
    try {
      await expect(downloadPinned(manifest, dir)).rejects.toThrow(/hash mismatch/);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      server.close();
    }
  });

  it("rejects an untrusted redirect from a loopback development feed", async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      response.writeHead(302, { Location: "https://evil.example/manifest.json" });
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    try {
      await expect(fetchManifest(`http://127.0.0.1:${address.port}/feed.json`)).rejects.toThrow(
        /untrusted release redirect refused/,
      );
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("verifies installer hash and confines it to the update directory", async () => {
    const dir = await makeTemp();
    const bytes = Buffer.from("signed installer fixture");
    const file = join(dir, "Kreoda-Setup.exe");
    await writeFile(file, bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    expect(await verifyPinnedInstaller(file, digest, dir)).toBe(true);
    expect(await verifyPinnedInstaller(file, "f".repeat(64), dir)).toBe(false);
    expect(await verifyPinnedInstaller(join(dir, "..", "outside.exe"), digest, dir)).toBe(false);
  });

  it("activates only a scheduled Windows install during will-quit", async () => {
    const calls: string[] = [];
    const handler = createInstallOnQuitHandler({
      platform: "win32",
      verify: async (installer) => { calls.push(`verify:${installer.path}`); return true; },
      launch: async (filePath) => { calls.push(`launch:${filePath}`); },
      quit: () => { calls.push("quit"); },
      onError: (error) => { calls.push(`error:${String(error)}`); },
    });
    let prevented = false;
    handler.willQuit({ preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(false);
    expect(calls).toEqual([]);

    handler.schedule({ path: "C:\\updates\\Kreoda-Setup.exe", sha256: "a".repeat(64) });
    handler.willQuit({ preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    handler.willQuit({ preventDefault: () => { prevented = true; } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([
      "verify:C:\\updates\\Kreoda-Setup.exe",
      "launch:C:\\updates\\Kreoda-Setup.exe",
      "quit",
    ]);
  });

  it("never launches a scheduled installer outside Windows", async () => {
    const calls: string[] = [];
    const handler = createInstallOnQuitHandler({
      platform: "darwin",
      verify: async () => { calls.push("verify"); return false; },
      launch: async () => { calls.push("launch"); },
      quit: () => { calls.push("quit"); },
      onError: () => { calls.push("error"); },
    });
    handler.schedule({ path: "/updates/Kreoda-Setup.exe", sha256: "a".repeat(64) });
    handler.willQuit({ preventDefault: () => { calls.push("prevent"); } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([]);
  });

  it("does not launch if scheduled installer re-check fails", async () => {
    const calls: string[] = [];
    const handler = createInstallOnQuitHandler({
      platform: "win32",
      verify: async () => { calls.push("verify"); return false; },
      launch: async () => { calls.push("launch"); },
      quit: () => { calls.push("quit"); },
      onError: () => { calls.push("error"); },
    });
    handler.schedule({ path: "C:\\updates\\Kreoda-Setup.exe", sha256: "a".repeat(64) });
    let prevented = false;
    handler.willQuit({ preventDefault: () => { prevented = true; } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prevented).toBe(true);
    expect(calls).toEqual(["verify", "error", "quit"]);
  });

  it("fails a download write immediately when stream error already occurred", async () => {
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error("disk write failed"));
      },
    });
    output.on("error", () => {});
    output.write(Buffer.from("initial"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(writeDownloadChunk(output, Buffer.from("next"))).rejects.toThrow(
      "disk write failed",
    );
  });
});
