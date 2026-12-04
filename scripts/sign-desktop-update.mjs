#!/usr/bin/env node
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  timingSafeEqual,
} from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import * as path from "node:path";

const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAL9caJ6213sGC011BD6hykRlmUTYoDE6bQkCRj0Og74o=
-----END PUBLIC KEY-----`;
const MAX_INSTALLER_BYTES = 2 * 1024 * 1024 * 1024;

function validVersion(value) {
  return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value) &&
    value.split(".").every((part) => {
      const number = Number(part);
      return Number.isSafeInteger(number) && number >= 0 && String(number) === part;
    });
}

function releaseUrl(version) {
  if (!validVersion(version)) throw new Error("version must be numeric X.Y.Z");
  return `https://github.com/JackoPeru/Kreoda/releases/download/v${version}/Kreoda-Setup.exe`;
}

async function readSigningKey() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 4096) throw new Error("stdin key input is too large");
    chunks.push(chunk);
  }
  const encoded = Buffer.concat(chunks).toString("ascii").trim();
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error("stdin must contain base64 PKCS#8 DER only");
  }
  const der = Buffer.from(encoded, "base64");
  if (!der.length || der.toString("base64") !== encoded) {
    throw new Error("stdin key is not canonical base64");
  }
  let privateKey;
  try {
    privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } catch {
    throw new Error("stdin key is not valid PKCS#8 DER");
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("stdin private key must be Ed25519");
  }
  const actualPublicKey = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  const expectedPublicKey = createPublicKey(PUBLIC_KEY).export({ type: "spki", format: "der" });
  if (actualPublicKey.length !== expectedPublicKey.length ||
      !timingSafeEqual(actualPublicKey, expectedPublicKey)) {
    throw new Error("stdin private key does not match the built-in update trust anchor");
  }
  return privateKey;
}

async function hashInstaller(filePath) {
  const absolute = path.resolve(filePath);
  const before = await fs.lstat(absolute);
  if (!before.isFile() || before.isSymbolicLink() || before.size <= 0 ||
      before.size > MAX_INSTALLER_BYTES || path.basename(absolute) !== "Kreoda-Setup.exe") {
    throw new Error("installer path must name a regular Kreoda-Setup.exe under 2 GiB");
  }
  const handle = await fs.open(absolute, "r");
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.size !== before.size) {
      throw new Error("installer changed while opening");
    }
    const hash = createHash("sha256");
    const input = handle.createReadStream({ autoClose: false });
    for await (const chunk of input) hash.update(chunk);
    const after = await handle.stat();
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
      throw new Error("installer changed while hashing");
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

async function writeManifest(filePath, contents) {
  const absolute = path.resolve(filePath);
  if (path.basename(absolute) !== "kreoda-update.json") {
    throw new Error("manifest output filename must be kreoda-update.json");
  }
  const parent = path.dirname(absolute);
  const parentInfo = await fs.lstat(parent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) {
    throw new Error("manifest output parent must be an existing directory");
  }
  let handle;
  let created = false;
  try {
    handle = await fs.open(absolute, "wx", 0o600);
    created = true;
    await handle.writeFile(`${JSON.stringify(contents, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (created) await fs.unlink(absolute).catch(() => {});
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 4) {
    throw new Error(
      "usage: node scripts/sign-desktop-update.mjs <version> <asset-url> <installer-file> <manifest-file>",
    );
  }
  const [version, assetUrl, installerFile, manifestFile] = args;
  const expectedUrl = releaseUrl(version);
  if (assetUrl !== expectedUrl) throw new Error("asset URL must match this version's GitHub release");
  if (path.resolve(installerFile).toLowerCase() === path.resolve(manifestFile).toLowerCase()) {
    throw new Error("installer and manifest paths must differ");
  }

  const privateKey = await readSigningKey();
  const sha256 = await hashInstaller(installerFile);
  const payload = Buffer.from(`${version}\n${assetUrl}\n${sha256}`, "utf8");
  const signature = sign(null, payload, privateKey).toString("base64");
  await writeManifest(manifestFile, { version, url: assetUrl, sha256, signature });
  process.stdout.write(`Wrote signed Kreoda update manifest: ${version} ${sha256}\n`);
}

main().catch((error) => {
  process.stderr.write(`sign-desktop-update: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
