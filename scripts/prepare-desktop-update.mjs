import { spawn } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const desktop = path.join(repo, "apps", "desktop");
const repositoryUrl = "https://github.com/JackoPeru/Kreoda";
const packagedFiles = new Set([".vite", "assets", "dist", "node_modules", "package.json"]);
const homeAssetFiles = new Set([
  "reference-home.mp4",
  "reference-home-poster.png",
  "quote-mountains.png",
]);

function requireInside(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("Release paths must stay inside the Kreoda workspace: " + target);
  }
}

async function readKey() {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 4096) throw new Error("Update signing key input exceeds 4 KiB.");
    }
    if (size === 0) throw new Error("Supply the update signing key via stdin.");
    return Buffer.concat(chunks, size);
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

function run(executable, args, { env = process.env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: repo,
      env,
      stdio: [input ? "pipe" : "ignore", "inherit", "inherit"],
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(path.basename(executable) + " failed with exit code " + code + "."));
    });
    if (input) {
      child.stdin.once("error", reject);
      child.stdin.end(input);
    }
  });
}

async function signFile(signtool, thumbprint, file) {
  await run(signtool, [
    "sign", "/fd", "SHA256", "/s", "My", "/sha1", thumbprint,
    "/tr", "http://timestamp.digicert.com", "/td", "SHA256", file,
  ]);

  const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0");
  const check = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$signature = Get-AuthenticodeSignature -LiteralPath $env:KREODA_PREP_SIGNED_FILE",
    "$certificate = $signature.SignerCertificate",
    "$trusted = $signature.Status -eq 'Valid'",
    "$internal = ($signature.Status -in @('UnknownError', 'NotTrusted')) -and ($certificate.Subject -eq $certificate.Issuer)",
    "if (!$certificate -or $certificate.Thumbprint -ine $env:KREODA_PREP_SIGNER -or !$signature.TimeStamperCertificate -or !($trusted -or $internal)) {",
    "  throw 'Authenticode verification failed for the release file.'",
    "}",
  ].join("\n");
  await run(path.join(powershell, "powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(check, "utf16le").toString("base64"),
  ], {
    env: {
      ...process.env,
      PSModulePath: path.join(powershell, "Modules"),
      KREODA_PREP_SIGNED_FILE: file,
      KREODA_PREP_SIGNER: thumbprint,
    },
  });
}

async function prepare() {
  const args = process.argv.slice(2);
  if (args.length !== 4) {
    throw new Error("Usage: node scripts/prepare-desktop-update.mjs <workspace-root> <signtool-exe> <thumbprint> <output-directory>");
  }
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Desktop release preparation requires Windows x64.");
  }

  const [workspaceArg, signtoolArg, thumbprintArg, outputArg] = args;
  if (!/^[\da-f]{40}$/i.test(thumbprintArg)) throw new Error("Specify a 40-hex certificate thumbprint.");
  const workspace = await fs.realpath(workspaceArg);
  const checkout = await fs.realpath(repo);
  if (path.relative(workspace, checkout)) requireInside(workspace, checkout);
  const temp = await fs.realpath(path.join(workspace, ".codex", "tmp"));
  requireInside(workspace, temp);
  const signtool = await fs.realpath(signtoolArg);
  if (path.basename(signtool).toLowerCase() !== "signtool.exe" || !(await fs.stat(signtool)).isFile()) {
    throw new Error("Specify the Windows SDK signtool.exe.");
  }
  const outputParent = await fs.realpath(path.dirname(path.resolve(outputArg)));
  const output = path.join(outputParent, path.basename(path.resolve(outputArg)));
  requireInside(workspace, output);
  try {
    await fs.lstat(output);
    throw new Error("The release output directory already exists.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const { version } = JSON.parse(await fs.readFile(path.join(desktop, "package.json"), "utf8"));
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
      !version.split(".").every((part) => Number.isSafeInteger(Number(part)))) {
    throw new Error("Desktop package.json needs a numeric X.Y.Z release version.");
  }
  await Promise.all([".vite/build/main.cjs", ".vite/build/preload.cjs", "dist/index.html"]
    .map((file) => fs.access(path.join(desktop, file), constants.R_OK)));
  if (process.stdin.isTTY) throw new Error("Pipe the update signing key via stdin.");

  const updateKey = await readKey();
  let stage;
  try {
    stage = await fs.mkdtemp(path.join(temp, "kreoda-desktop-update-"));
    await fs.mkdir(path.join(stage, "squirrel-temp"));
    process.env.TEMP = stage;
    process.env.TMP = stage;
    process.env.TMPDIR = stage;
    process.env.SQUIRREL_TEMP = path.join(stage, "squirrel-temp");
    delete process.env.KREODA_WINDOWS_SIGNING_THUMBPRINT;

    // Squirrel resolves the installer icon relative to the current directory.
    process.chdir(desktop);
    const requireDesktop = createRequire(path.join(desktop, "package.json"));
    const { api } = requireDesktop("@electron-forge/core");
    // Forge loads the project config again for package and make.
    const loader = requireDesktop(path.resolve(
      path.dirname(requireDesktop.resolve("@electron-forge/core")), "../util/forge-config.js",
    ));
    const config = await loader.default(desktop);
    config.packagerConfig.ignore = (file) => {
      const parts = file.split(/[\\/]+/).filter(Boolean);
      const firstPart = parts[0];
      if (firstPart && !packagedFiles.has(firstPart)) return true;
      if (parts[0] !== "dist" || parts[1] !== "home" || parts[2] !== "assets") return false;
      return parts.length > 3 && (parts.length !== 4 || !homeAssetFiles.has(parts[3]));
    };
    loader.registerForgeConfigForDirectory(desktop, config);

    const build = { dir: desktop, platform: "win32", arch: "x64", outDir: stage };
    console.log("Packaging Kreoda Desktop " + version + ".");
    await api.package(build);
    const thumbprint = thumbprintArg.toUpperCase();
    await signFile(signtool, thumbprint, path.join(stage, "Kreoda-win32-x64", "Kreoda.exe"));

    await api.make({ ...build, skipPackage: true, overrideTargets: ["squirrel"] });
    const setup = path.join(stage, "make", "squirrel.windows", "x64", "Kreoda-" + version + " Setup.exe");
    await signFile(signtool, thumbprint, setup);

    const ready = path.join(stage, "ready");
    await fs.mkdir(ready);
    const installer = path.join(ready, "Kreoda-Setup.exe");
    const manifest = path.join(ready, "kreoda-update.json");
    await fs.rename(setup, installer);
    await run(process.execPath, [
      path.join(repo, "scripts", "sign-desktop-update.mjs"),
      version,
      repositoryUrl + "/releases/download/v" + version + "/Kreoda-Setup.exe",
      installer,
      manifest,
    ], { input: updateKey });

    // Windows refuses to replace an existing destination directory here.
    await fs.rename(ready, output);
    console.log("Prepared Kreoda-Setup.exe and kreoda-update.json in " + output);
  } finally {
    updateKey.fill(0);
    if (stage) {
      requireInside(temp, await fs.realpath(stage));
      await fs.rm(stage, { recursive: true, force: true });
    }
  }
}

prepare().catch((error) => {
  console.error("prepare-desktop-update: " + error.message);
  process.exitCode = 1;
});
