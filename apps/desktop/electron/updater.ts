// Signed updater, main-process half. Manifests use Ed25519; installer bytes
// are streamed to disk and SHA-256 pinned before any user-approved launch.

import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import { get as httpsGet } from "node:https";
import { get as httpGet } from "node:http";
import * as path from "node:path";
import type { Writable } from "node:stream";
import {
  isNewer,
  isValidVersion,
  parseManifest,
  signedPayloadBytes,
  type UpdateManifest,
} from "../src/updater/manifest";

export type { UpdateManifest };

export const BUILTIN_UPDATE_FEED_URL =
  "https://github.com/JackoPeru/Kreoda/releases/latest/download/kreoda-update.json";
export const BUILTIN_UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAL9caJ6213sGC011BD6hykRlmUTYoDE6bQkCRj0Og74o=
-----END PUBLIC KEY-----`;
const RELEASE_REPOSITORY_ID = "1378083099";
const FETCH_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 4;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export interface UpdateRuntimeConfig {
  feedUrl: string;
  publicKeyPem: string;
  official: boolean;
}

export function resolveUpdateConfig(options: {
  isPackaged: boolean;
  platform: string;
  env: NodeJS.ProcessEnv;
}): UpdateRuntimeConfig | null {
  if (options.isPackaged) {
    return options.platform === "win32"
      ? {
          feedUrl: BUILTIN_UPDATE_FEED_URL,
          publicKeyPem: BUILTIN_UPDATE_PUBLIC_KEY,
          official: true,
        }
      : null;
  }

  const feedUrl = options.env.KREODA_UPDATE_FEED;
  const publicKeyPem = options.env.KREODA_UPDATE_PUBKEY;
  if (feedUrl === undefined && publicKeyPem === undefined) return null;
  if (!feedUrl || !publicKeyPem) {
    throw new Error(
      "development updater override requires both KREODA_UPDATE_FEED and KREODA_UPDATE_PUBKEY",
    );
  }
  return { feedUrl, publicKeyPem, official: false };
}

export function shouldAutoCheckUpdates(
  config: UpdateRuntimeConfig | null,
  backgroundTest: boolean,
): boolean {
  return !!config && !backgroundTest;
}

export function officialReleaseInstallerUrl(version: string): string {
  if (!isValidVersion(version)) throw new Error("invalid update version");
  return `https://github.com/JackoPeru/Kreoda/releases/download/v${version}/Kreoda-Setup.exe`;
}

export function isOfficialReleaseInstallerUrl(
  url: string,
  version: string,
): boolean {
  return isValidVersion(version) && url === officialReleaseInstallerUrl(version);
}

type ReleaseResource = "manifest" | "installer";

function safeHttpsUrl(url: URL): boolean {
  return url.protocol === "https:" && !url.username && !url.password &&
    !url.port && !url.hash;
}

function versionedReleasePath(resource: ReleaseResource): RegExp {
  return resource === "manifest"
    ? /^\/JackoPeru\/Kreoda\/releases\/download\/v(\d+\.\d+\.\d+)\/kreoda-update\.json$/
    : /^\/JackoPeru\/Kreoda\/releases\/download\/v(\d+\.\d+\.\d+)\/Kreoda-Setup\.exe$/;
}

/** GitHub's exact repository path may redirect to its repository-scoped asset CDN. */
export function isAllowedGitHubReleaseRedirect(
  fromUrl: string,
  toUrl: string,
  resource: ReleaseResource,
): boolean {
  let from: URL;
  let to: URL;
  try {
    from = new URL(fromUrl);
    to = new URL(toUrl, from);
  } catch {
    return false;
  }
  if (!safeHttpsUrl(from) || from.hostname !== "github.com") return false;
  if (!safeHttpsUrl(to)) return false;

  const fromVersioned = versionedReleasePath(resource).exec(from.pathname);
  const fromIsLatestManifest = resource === "manifest" &&
    from.href === BUILTIN_UPDATE_FEED_URL;
  if (!fromVersioned && !fromIsLatestManifest) return false;

  if (to.hostname === "github.com") {
    return fromIsLatestManifest && resource === "manifest" &&
      isValidVersion(versionedReleasePath("manifest").exec(to.pathname)?.[1]) &&
      !to.search;
  }
  if (to.hostname !== "release-assets.githubusercontent.com" || !fromVersioned) {
    return false;
  }
  return to.pathname ===
      `/github-production-release-asset/${RELEASE_REPOSITORY_ID}/${to.pathname.split("/").at(-1)}` &&
    /^\/github-production-release-asset\/1378083099\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(to.pathname) &&
    to.search.length > 1 && to.search.length <= 8192;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" ||
    hostname === "::1" || hostname === "[::1]";
}

function fetchStream(
  url: string,
  maxBytes: number,
  onChunk: (chunk: Buffer) => void | Promise<void>,
  releaseResource?: ReleaseResource,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const request = (currentUrl: string, redirects: number): void => {
      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch {
        fail(new Error("not a URL"));
        return;
      }
      if (parsed.username || parsed.password || parsed.hash) {
        fail(new Error("update URL cannot contain credentials or a fragment"));
        return;
      }
      const loopback = isLoopback(parsed.hostname);
      const getter = parsed.protocol === "https:" ? httpsGet : httpGet;
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
        fail(new Error("https required (http only for loopback)"));
        return;
      }

      const req = getter(parsed, signal ? { signal } : {}, (res) => {
        const code = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(code)) {
          const location = res.headers.location;
          res.resume();
          if (!location) {
            fail(new Error("release redirect missing Location"));
            return;
          }
          let next: URL;
          try {
            next = new URL(location, parsed);
          } catch {
            fail(new Error("release redirect is not a URL"));
            return;
          }
          if (!releaseResource || redirects >= MAX_REDIRECTS ||
              !isAllowedGitHubReleaseRedirect(parsed.href, next.href, releaseResource)) {
            fail(new Error("untrusted release redirect refused"));
            return;
          }
          request(next.href, redirects + 1);
          return;
        }
        if (code !== 200) {
          res.resume();
          fail(new Error(`feed answered ${code}`));
          return;
        }

        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            fail(new Error("response too large"));
            return;
          }
          res.pause();
          Promise.resolve(onChunk(chunk)).then(
            () => res.resume(),
            (error: unknown) => {
              res.destroy();
              fail(error instanceof Error ? error : new Error(String(error)));
            },
          );
        });
        res.on("aborted", () => fail(new Error("response aborted")));
        res.on("error", fail);
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve();
        });
      });
      req.setTimeout(FETCH_TIMEOUT_MS, () => {
        req.destroy(new Error("feed timed out"));
      });
      req.on("error", fail);
    };

    request(url, 0);
  });
}

/** Fetch + validate the feed manifest (no trust implied yet). */
export async function fetchManifest(
  feedUrl: string,
  options: { allowGitHubReleaseRedirects?: boolean } = {},
): Promise<UpdateManifest> {
  if (options.allowGitHubReleaseRedirects && feedUrl !== BUILTIN_UPDATE_FEED_URL) {
    throw new Error("GitHub redirects are only enabled for the built-in release feed");
  }
  const chunks: Buffer[] = [];
  await fetchStream(
    feedUrl,
    MAX_MANIFEST_BYTES,
    (chunk) => {
      chunks.push(chunk);
    },
    options.allowGitHubReleaseRedirects ? "manifest" : undefined,
  );
  const bytes = Buffer.concat(chunks);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("feed manifest is not JSON");
  }
  return parseManifest(raw);
}

/** Ed25519-verify the manifest against a PEM SPKI public key. */
export function verifyManifest(
  manifest: UpdateManifest,
  publicKeyPem: string,
): boolean {
  let key;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    throw new Error("update public key is not a PEM SPKI key");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("update key must be Ed25519");
  }
  const payload = signedPayloadBytes(manifest);
  if (!/^[A-Za-z0-9+/]{86}==$/.test(manifest.signature)) return false;
  const signature = Buffer.from(manifest.signature, "base64");
  if (signature.length !== 64) return false;
  try {
    return verify(
      null,
      Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength),
      key,
      signature,
    );
  } catch {
    return false;
  }
}

/** Authenticate the producer before treating a feed as current or newer. */
export async function checkTrustedFeed(
  feedUrl: string,
  currentVersion: string,
  publicKeyPem: string,
  options: { official?: boolean; allowGitHubReleaseRedirects?: boolean } = {},
): Promise<{ available: boolean; manifest?: UpdateManifest }> {
  const manifest = await fetchManifest(feedUrl, {
    allowGitHubReleaseRedirects: options.allowGitHubReleaseRedirects,
  });
  if (!verifyManifest(manifest, publicKeyPem)) {
    throw new Error("update manifest signature is invalid");
  }
  if (options.official &&
      !isOfficialReleaseInstallerUrl(manifest.url, manifest.version)) {
    throw new Error("official update URL does not match signed release version");
  }
  if (!isNewer(currentVersion, manifest.version)) return { available: false };
  return { available: true, manifest };
}

export async function verifyPinnedInstaller(
  filePath: string,
  expectedSha256: string,
  updateDir: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) return false;
  try {
    const resolvedDir = path.resolve(updateDir);
    const resolvedFile = path.resolve(filePath);
    const samePath = (a: string, b: string): boolean =>
      process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!samePath(path.dirname(resolvedFile), resolvedDir)) return false;
    const info = await fs.lstat(resolvedFile);
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0 ||
        info.size > MAX_DOWNLOAD_BYTES) return false;
    const realDir = await fs.realpath(resolvedDir);
    const realFile = await fs.realpath(resolvedFile);
    if (!samePath(path.dirname(realFile), realDir)) return false;

    const hash = createHash("sha256");
    await new Promise<void>((resolve, reject) => {
      const input = createReadStream(realFile);
      input.on("data", (chunk: Buffer) => hash.update(chunk));
      input.once("error", reject);
      input.once("end", resolve);
    });
    return hash.digest("hex") === expectedSha256;
  } catch {
    return false;
  }
}

export async function writeDownloadChunk(output: Writable, chunk: Buffer): Promise<void> {
  if (output.errored) throw output.errored;
  if (!output.write(chunk)) {
    if (output.errored) throw output.errored;
    await once(output, "drain");
  }
  if (output.errored) throw output.errored;
}

const pendingDownloads = new Map<string, Promise<string>>();

/** Download to a unique partial file; only a hash-matched installer is kept. */
export function downloadPinned(
  inputManifest: UpdateManifest,
  destDir: string,
  options: { allowGitHubReleaseRedirects?: boolean } = {},
): Promise<string> {
  const manifest = parseManifest(inputManifest);
  const key = `${path.resolve(destDir)}\0${manifest.url}\0${manifest.sha256}`;
  const pending = pendingDownloads.get(key);
  if (pending) return pending;
  let operation: Promise<string>;
  operation = downloadPinnedOnce(manifest, destDir, options).finally(() => {
    if (pendingDownloads.get(key) === operation) pendingDownloads.delete(key);
  });
  pendingDownloads.set(key, operation);
  return operation;
}

async function downloadPinnedOnce(
  manifest: UpdateManifest,
  destDir: string,
  options: { allowGitHubReleaseRedirects?: boolean },
): Promise<string> {
  await fs.mkdir(destDir, { recursive: true });
  if (options.allowGitHubReleaseRedirects &&
      !isOfficialReleaseInstallerUrl(manifest.url, manifest.version)) {
    throw new Error("official update URL does not match signed release version");
  }
  const rawName = path.basename(new URL(manifest.url).pathname);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(exe|msi|dmg|pkg|AppImage|zip)$/.test(rawName)) {
    throw new Error("unsafe download filename");
  }
  const dest = path.join(destDir, rawName);
  if (await verifyPinnedInstaller(dest, manifest.sha256, destDir)) return dest;
  await fs.unlink(dest).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });

  const partial = `${dest}.${randomUUID()}.partial`;
  const hash = createHash("sha256");
  const out = createWriteStream(partial, { flags: "wx", mode: 0o600 });
  const outputDone = new Promise<void>((resolve, reject) => {
    out.once("error", reject);
    out.once("finish", resolve);
  });
  void outputDone.catch(() => {});
  const abort = new AbortController();
  const outputFailure = new Promise<never>((_resolve, reject) => {
    out.once("error", reject);
  });
  void outputFailure.catch((error: unknown) => abort.abort(error));

  try {
    const fetch = fetchStream(
      manifest.url,
      MAX_DOWNLOAD_BYTES,
      async (chunk) => {
        hash.update(chunk);
        await writeDownloadChunk(out, chunk);
      },
      options.allowGitHubReleaseRedirects ? "installer" : undefined,
      abort.signal,
    );
    await Promise.race([fetch, outputFailure]);
    out.end();
    await outputDone;
    if (hash.digest("hex") !== manifest.sha256) {
      throw new Error("download hash mismatch — discarded");
    }
    await fs.rename(partial, dest);
    return dest;
  } catch (error) {
    abort.abort(error);
    if (!out.closed) {
      const closed = once(out, "close").catch(() => {});
      out.destroy();
      await closed;
    }
    await fs.unlink(partial).catch(() => {});
    throw error;
  }
}

export interface ScheduledInstaller {
  path: string;
  sha256: string;
}

export function createInstallOnQuitHandler(options: {
  platform: string;
  verify: (installer: ScheduledInstaller) => Promise<boolean>;
  launch: (filePath: string) => Promise<void>;
  quit: () => void;
  onError: (error: unknown) => void | Promise<void>;
}): {
  schedule: (installer: ScheduledInstaller | null) => void;
  willQuit: (event: { preventDefault: () => void }) => void;
} {
  let scheduled: ScheduledInstaller | null = null;
  let activating = false;
  let quitAllowed = false;
  return {
    schedule(installer) {
      scheduled = options.platform === "win32" ? installer : null;
      quitAllowed = false;
    },
    willQuit(event) {
      if (options.platform !== "win32" || !scheduled || quitAllowed) return;
      event.preventDefault();
      if (activating) return;
      activating = true;
      const installer = scheduled;
      void (async () => {
        try {
          if (!await options.verify(installer)) {
            throw new Error("scheduled installer failed SHA-256 re-check");
          }
          await options.launch(installer.path);
        } catch (error) {
          try {
            await options.onError(error);
          } catch {
            // Quit still follows the user's original quit action.
          }
        } finally {
          scheduled = null;
          quitAllowed = true;
          options.quit();
        }
      })();
    },
  };
}
