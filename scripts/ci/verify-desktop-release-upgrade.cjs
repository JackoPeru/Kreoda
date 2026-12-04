"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { pipeline } = require("node:stream/promises");
const { Readable, Transform } = require("node:stream");

const BRANCH = "codex/desktop-release-upgrade-qa";
const BASE = "f0010ef8bfca9bc7b86889bd63322f2060e59288";
const REPOSITORY = "JackoPeru/Kreoda";
const OLD_VERSION = "0.1.1";
const NEW_VERSION = "0.1.2";
const OLD_SETUP_URL = "https://github.com/" + REPOSITORY + "/releases/download/v" + OLD_VERSION + "/Kreoda-Setup.exe";
const OLD_SETUP_BYTES = 255394904;
const OLD_SETUP_SHA256 = "bc50ecc3c2ccf2e43cae42356fd17251281feab1f7925736efb0223966391bf6";
const UPDATE_SETUP_BYTES = 255395928;
const UPDATE_SETUP_SHA256 = "43734941fd44fc0c8956ba583a9f28c3508188ec4ac8a606d19ded754cf46aec";
const TOTAL_TIMEOUT_MS = 45 * 60 * 1000;
let deadline = 0;
let stage = "guard";

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function samePath(left, right) {
  return typeof left === "string" && typeof right === "string" &&
    path.win32.resolve(left).toLowerCase() === path.win32.resolve(right).toLowerCase();
}

function inside(parent, candidate) {
  const relative = path.win32.relative(path.win32.resolve(parent), path.win32.resolve(candidate));
  return relative !== "" && !relative.startsWith("..") && !path.win32.isAbsolute(relative);
}

function git(root, args) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    throw new Error("checkout Git identity could not be verified");
  }
}

function guardRunner() {
  const env = process.env;
  requireThat(process.platform === "win32" && process.arch === "x64" &&
    env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.RUNNER_OS === "Windows" && env.RUNNER_ARCH === "X64" &&
    env.PROCESSOR_ARCHITECTURE === "AMD64",
  "requires a GitHub-hosted Windows AMD64 runner");
  requireThat(env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF_TYPE === "branch" &&
    env.GITHUB_REF === "refs/heads/" + BRANCH,
  "requires the authorized QA branch push");
  requireThat(env.GITHUB_REPOSITORY === REPOSITORY && /^[0-9a-f]{40}$/i.test(env.GITHUB_SHA ?? ""),
    "unexpected repository or workflow commit");

  const root = path.resolve(env.GITHUB_WORKSPACE ?? "");
  requireThat(path.isAbsolute(root) && samePath(process.cwd(), root),
    "current directory must be the exact GitHub checkout root");
  requireThat(samePath(fs.realpathSync.native(root), fs.realpathSync.native(process.cwd())),
    "checkout root cannot resolve through a link");
  requireThat(fs.existsSync(path.join(root, "apps", "desktop", "package.json")) &&
    fs.existsSync(path.join(root, "scripts", "ci", "verify-desktop-release-upgrade.cjs")),
  "expected Kreoda Desktop checkout is incomplete");
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "apps", "desktop", "package.json"), "utf8"));
  requireThat(packageJson.name === "@kreoda/desktop" && packageJson.version === NEW_VERSION,
    "checkout Desktop package is not the pinned 0.1.2 source");

  const head = git(root, ["rev-parse", "HEAD"]);
  const origin = git(root, ["remote", "get-url", "origin"]);
  requireThat(head.toLowerCase() === env.GITHUB_SHA.toLowerCase(),
  "checkout is not the exact QA branch invocation commit");
  requireThat(origin === "https://github.com/" + REPOSITORY + ".git" ||
    origin === "https://github.com/" + REPOSITORY ||
    origin === "git@github.com:" + REPOSITORY + ".git",
  "checkout origin is not the Kreoda repository");
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", BASE, head], {
      cwd: root,
      stdio: "ignore",
      windowsHide: true,
    });
  } catch {
    throw new Error("checkout is not based on the approved QA starting commit");
  }

  const runnerTemp = path.resolve(env.RUNNER_TEMP ?? "");
  requireThat(path.isAbsolute(runnerTemp) && !samePath(root, runnerTemp) &&
    !inside(root, runnerTemp) && !inside(runnerTemp, root),
    "isolated GitHub runner temp directory unavailable");
  requireThat(typeof env.LOCALAPPDATA === "string" && path.win32.isAbsolute(env.LOCALAPPDATA),
    "per-user install root unavailable");
  const installRoot = path.join(env.LOCALAPPDATA, "kreoda");
  requireThat(!fs.existsSync(installRoot), "Kreoda install root already exists on this runner");
  return { root, runnerTemp, installRoot };
}

function remainingMs() {
  const value = deadline - Date.now();
  requireThat(value > 0, "total timeout at stage " + stage);
  return value;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.min(ms, remainingMs())));
}

async function waitFor(label, check, timeoutMs) {
  const end = Math.min(deadline, Date.now() + timeoutMs);
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(1500);
  }
  throw new Error("timeout waiting for " + label);
}

function safeChildEnvironment() {
  const env = {};
  for (const name of [
    "SystemRoot", "SystemDrive", "WINDIR", "PATH", "LOCALAPPDATA", "APPDATA",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "PROGRAMDATA", "USERNAME",
    "USERDOMAIN", "ComSpec", "TEMP", "TMP", "TMPDIR",
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

function powershellPath() {
  return path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function runPowerShell(body, payload, timeoutMs = 30000) {
  const executable = powershellPath();
  requireThat(fs.existsSync(executable), "hosted Windows PowerShell unavailable");
  const payloadLiteral = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const source = "$ErrorActionPreference = 'Stop'\n$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
    payloadLiteral + "')) | ConvertFrom-Json\n" + body;
  const encoded = Buffer.from(source, "utf16le").toString("base64");
  const limit = Math.max(1000, Math.min(timeoutMs, remainingMs()));
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      cwd: process.env.GITHUB_WORKSPACE,
      env: safeChildEnvironment(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error("timeout in Windows verification helper"));
    }, limit);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 128 * 1024 && !settled) {
        settled = true;
        clearTimeout(timer);
        child.kill();
        reject(new Error("Windows verification helper output exceeded limit"));
      }
    });
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("Windows verification helper could not start"));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error("Windows verification helper failed closed"));
      else resolve(stdout.trim());
    });
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    const timer = setTimeout(() => stream.destroy(new Error("hash deadline")), remainingMs());
    stream.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => {
      clearTimeout(timer);
      resolve(hash.digest("hex"));
    });
  });
}

function allowedReleaseRedirect(finalUrl) {
  const url = new URL(finalUrl);
  return url.protocol === "https:" && !url.username && !url.password && !url.hash &&
    ((url.hostname === "github.com" && url.pathname === new URL(OLD_SETUP_URL).pathname) ||
      (url.hostname === "release-assets.githubusercontent.com" &&
        url.pathname.startsWith("/github-production-release-asset/1378083099/")));
}

async function downloadPinned(url, destination, expectedBytes, expectedSha, label) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const partial = destination + "." + attempt + ".partial";
    try {
      await fsp.rm(partial, { force: true });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(12 * 60 * 1000, remainingMs()));
      try {
        const response = await fetch(url, { redirect: "follow", signal: controller.signal });
        if (response.status !== 200 || !allowedReleaseRedirect(response.url)) {
          await response.body?.cancel();
          throw new Error(label + " returned an untrusted public release response");
        }
        requireThat(response.body !== null, label + " response has no body");
        const hash = crypto.createHash("sha256");
        let bytes = 0;
        const verifier = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > expectedBytes) return callback(new Error("asset exceeds pinned size"));
            hash.update(chunk);
            callback(null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(response.body),
          verifier,
          fs.createWriteStream(partial, { flags: "wx" }),
          { signal: controller.signal },
        );
        requireThat(bytes === expectedBytes && hash.digest("hex") === expectedSha,
          label + " did not match pinned bytes and SHA256");
      } finally {
        clearTimeout(timer);
      }
      await fsp.rename(partial, destination);
      return;
    } catch (error) {
      await fsp.rm(partial, { force: true }).catch(() => {});
      if (attempt === 3 || remainingMs() < 5000) throw error;
      await delay(attempt * 2000);
    }
  }
}

function versionPaths(installRoot, version) {
  const appRoot = path.join(installRoot, "app-" + version);
  return {
    appRoot,
    exe: path.join(appRoot, "Kreoda.exe"),
    asar: path.join(appRoot, "resources", "app.asar"),
    releases: path.join(installRoot, "packages", "RELEASES"),
    updateExe: path.join(installRoot, "Update.exe"),
    stubExe: path.join(installRoot, "Kreoda.exe"),
  };
}

async function readStartMenuShortcut(installRoot, version) {
  const paths = versionPaths(installRoot, version);
  const body = [
    "$programs = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)",
    "if (-not $programs -or -not (Test-Path -LiteralPath $programs -PathType Container)) { throw 'Programs folder missing' }",
    "$expectedExe = [IO.Path]::GetFullPath($payload.exe)",
    "$expectedUpdater = [IO.Path]::GetFullPath($payload.updateExe)",
    "$links = @(Get-ChildItem -LiteralPath $programs -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue)",
    "$shell = New-Object -ComObject WScript.Shell",
    "$valid = @()",
    "foreach ($link in $links) {",
    "  $shortcut = $shell.CreateShortcut($link.FullName)",
    "  $target = [string]$shortcut.TargetPath",
    "  $arguments = ([string]$shortcut.Arguments).Trim() -replace '\\s+', ' '",
    "  if (-not $target -or -not [IO.Path]::IsPathRooted($target)) { continue }",
    "  $target = [IO.Path]::GetFullPath($target)",
    "  $direct = $target -and [IO.Path]::IsPathRooted($target) -and",
    "    [IO.Path]::GetFullPath($target).Equals($expectedExe, [StringComparison]::OrdinalIgnoreCase) -and",
    "    $arguments.Length -eq 0",
    "  $stub = $target.Equals([IO.Path]::GetFullPath($payload.stubExe), [StringComparison]::OrdinalIgnoreCase) -and",
    "    $arguments.Length -eq 0",
    "  $update = $target -and [IO.Path]::IsPathRooted($target) -and",
    "    [IO.Path]::GetFullPath($target).Equals($expectedUpdater, [StringComparison]::OrdinalIgnoreCase) -and",
    "    $arguments -match '^--processStart(?:AndWait)?\\s+(?:\"Kreoda\\.exe\"|Kreoda\\.exe)$'",
    "  if ($direct -or $stub -or $update) {",
    "    $valid += [PSCustomObject]@{ path = $link.FullName; target = $target; arguments = $arguments }",
    "  }",
    "}",
    "ConvertTo-Json -InputObject ([object[]]$valid) -Compress",
  ].join("\n");
  const output = await runPowerShell(body, paths);
  const parsed = output ? JSON.parse(output) : [];
  const matches = Array.isArray(parsed) ? parsed : [parsed];
  if (matches.length !== 1) return null;
  return { ...matches[0], modifiedAt: fs.statSync(matches[0].path).mtimeMs };
}

function inspectVersion(installRoot, version) {
  const paths = versionPaths(installRoot, version);
  for (const file of [paths.updateExe, paths.exe, paths.asar, paths.releases]) {
    if (!fs.existsSync(file)) return null;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return null;
  }
  const releases = fs.readFileSync(paths.releases, "utf8");
  const packageLine = new RegExp(
    "(?:^|\\s)kreoda-" + version.replaceAll(".", "\\.") + "-full\\.nupkg(?:\\s|$)",
    "im",
  );
  if (!packageLine.test(releases)) return null;
  return {
    exeBytes: fs.statSync(paths.exe).size,
    asarBytes: fs.statSync(paths.asar).size,
    releasesBytes: fs.statSync(paths.releases).size,
    exeTime: fs.statSync(paths.exe).mtimeMs,
    asarTime: fs.statSync(paths.asar).mtimeMs,
  };
}

async function waitForInstalledVersion(installRoot, version, requireShortcut, timeoutMs) {
  let prior = "";
  let stable = 0;
  return waitFor("complete Squirrel " + version + " install and optional Start Menu hook", async () => {
    const artifacts = inspectVersion(installRoot, version);
    if (!artifacts) {
      prior = "";
      stable = 0;
      return null;
    }
    const shortcut = requireShortcut ? await readStartMenuShortcut(installRoot, version) : null;
    if (requireShortcut && !shortcut) {
      prior = "";
      stable = 0;
      return null;
    }
    const current = JSON.stringify({ artifacts, shortcut });
    stable = current === prior ? stable + 1 : 0;
    prior = current;
    return stable >= 2 ? { artifacts, shortcut, paths: versionPaths(installRoot, version) } : null;
  }, timeoutMs);
}

async function installUpdateDialogResponder(electronApp) {
  const expected = [
    {
      id: "download",
      type: "question",
      message: "Kreoda " + NEW_VERSION + " is available (signature verified).",
      buttons: ["Download", "Later"],
      defer: false,
    },
    {
      id: "install",
      type: "info",
      message: "Kreoda " + NEW_VERSION + " installer is verified and ready.",
      buttons: ["Install when Kreoda closes", "Reveal installer", "Later"],
      defer: true,
    },
  ];
  const installed = await electronApp.evaluate(({ app, dialog }, allowlist) => {
    const original = dialog.showMessageBox.bind(dialog);
    globalThis.__kreodaUpgradeDialogProof = [];
    globalThis.__kreodaUpgradeResumeInstall = null;
    dialog.showMessageBox = async (window, options) => {
      const match = allowlist.find((item) => item.type === options?.type &&
        item.message === options?.message && Array.isArray(options?.buttons) &&
        options.buttons.length === item.buttons.length &&
        options.buttons.every((button, index) => button === item.buttons[index]));
      if (!match) return original(window, options);
      globalThis.__kreodaUpgradeDialogProof.push({
        id: match.id,
        message: options.message,
        buttons: [...options.buttons],
        response: 0,
      });
      if (!match.defer) return { response: 0, checkboxChecked: false };
      if (globalThis.__kreodaUpgradeResumeInstall) throw new Error("duplicate exact install dialog");
      return new Promise((resolve) => {
        globalThis.__kreodaUpgradeResumeInstall = () => {
          globalThis.__kreodaUpgradeResumeInstall = null;
          resolve({ response: 0, checkboxChecked: false });
        };
      });
    };
    return typeof original === "function" && app.isPackaged;
  }, expected);
  requireThat(installed === true, "could not install exact-dialog Playwright responder");
}

async function waitForUpdateDialogs(electronApp) {
  return waitFor("the two exact signed update dialogs", async () => {
    const proof = await electronApp.evaluate(() => globalThis.__kreodaUpgradeDialogProof ?? []);
    if (proof.length > 2) throw new Error("unexpected extra updater dialog");
    return proof.length === 2 ? proof : null;
  }, 15 * 60 * 1000);
}

async function resumeVerifiedInstallDialog(electronApp) {
  const resumed = await electronApp.evaluate(() => {
    const resume = globalThis.__kreodaUpgradeResumeInstall;
    if (typeof resume !== "function") return false;
    resume();
    return true;
  });
  requireThat(resumed === true, "verified install dialog was not pending for the normal close action");
}

async function launchPackaged(electron, exe, profile, expectedVersion, expectedAsar, afterLaunch) {
  const launchEnv = safeChildEnvironment();
  requireThat(!Object.hasOwn(launchEnv, "KREODA_BACKGROUND_TEST"),
    "background test override must remain unset");
  const startedAt = Date.now();
  const app = await electron.launch({
    executablePath: exe,
    args: ["--start-hidden", "--user-data-dir=" + profile],
    env: launchEnv,
    timeout: Math.min(60000, remainingMs()),
  });
  try {
    if (afterLaunch) await afterLaunch(app);
    const identity = await app.evaluate(({ app: electronApp }) => ({
      packaged: electronApp.isPackaged,
      version: electronApp.getVersion(),
      executable: process.execPath,
      appPath: electronApp.getAppPath(),
      userData: electronApp.getPath("userData"),
    }));
    requireThat(identity.packaged && identity.version === expectedVersion &&
      samePath(identity.executable, exe) && samePath(identity.appPath, expectedAsar) &&
      samePath(identity.userData, profile),
    "packaged " + expectedVersion + " runtime identity mismatch");
    const window = await app.firstWindow({ timeout: Math.min(45000, remainingMs()) });
    await window.getByTestId("home-screen").waitFor({
      state: "visible",
      timeout: Math.min(60000, remainingMs()),
    });
    return { app, window, identity, pid: await app.evaluate(() => process.pid), startedAt };
  } catch (error) {
    await app.close().catch(() => {});
    throw error;
  }
}

async function findLifecycleProcesses(exe, since, event, version) {
  const body = [
    "$items = @(Get-CimInstance Win32_Process -Filter \"Name='Kreoda.exe'\" -ErrorAction SilentlyContinue |",
    "  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.Equals($payload.exe, [StringComparison]::OrdinalIgnoreCase) -and",
    "    $_.CommandLine -and $_.CommandLine.IndexOf($payload.event, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and",
    "    $_.CommandLine.IndexOf($payload.version, [StringComparison]::OrdinalIgnoreCase) -ge 0 } |",
    "  ForEach-Object {",
    "    $created = ([DateTime]$_.CreationDate).ToUniversalTime()",
    "    if ($created -ge [DateTime]::Parse($payload.since).ToUniversalTime()) {",
    "      [PSCustomObject]@{ pid = [int]$_.ProcessId; path = [string]$_.ExecutablePath;",
    "        command = [string]$_.CommandLine; created = $created.ToString('o') }",
    "    }",
    "  })",
    "ConvertTo-Json -InputObject ([object[]]$items) -Compress",
  ].join("\n");
  const output = await runPowerShell(body, {
    exe,
    since: new Date(since).toISOString(),
    event,
    version,
  });
  if (!output) return [];
  const parsed = JSON.parse(output);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function stopVerifiedLifecycleProcess(processInfo, exe, since, event, version) {
  requireThat(Number.isInteger(processInfo.pid) && samePath(processInfo.path, exe) &&
    processInfo.command.toLowerCase().includes(event.toLowerCase()) &&
    processInfo.command.includes(version) && Date.parse(processInfo.created) >= since - 2000,
  "refusing to touch an unverified Squirrel lifecycle process");
  const body = [
    "$proc = Get-CimInstance Win32_Process -Filter \"ProcessId=$($payload.pid)\" -ErrorAction SilentlyContinue",
    "if (-not $proc -or -not $proc.ExecutablePath -or",
    "    -not $proc.ExecutablePath.Equals($payload.exe, [StringComparison]::OrdinalIgnoreCase) -or",
    "    -not $proc.CommandLine -or",
    "    $proc.CommandLine.IndexOf($payload.event, [StringComparison]::OrdinalIgnoreCase) -lt 0 -or",
    "    $proc.CommandLine.IndexOf($payload.version, [StringComparison]::OrdinalIgnoreCase) -lt 0) { throw 'Lifecycle PID identity changed' }",
    "$created = ([DateTime]$proc.CreationDate).ToUniversalTime()",
    "if ($created -lt [DateTime]::Parse($payload.since).ToUniversalTime()) { throw 'Lifecycle PID predates this setup' }",
    "Stop-Process -Id ([int]$payload.pid) -Force -ErrorAction Stop",
    "Write-Output 'VERIFIED_PID_STOPPED'",
  ].join("\n");
  const output = await runPowerShell(body, {
    pid: processInfo.pid,
    exe,
    since: new Date(since).toISOString(),
    event,
    version,
  });
  requireThat(output === "VERIFIED_PID_STOPPED", "verified lifecycle PID was not stopped");
}

async function settleLifecycleProcess(exe, setupStartedAt, event, version) {
  const end = Math.min(deadline, Date.now() + 12000);
  let matches = [];
  do {
    matches = await findLifecycleProcesses(exe, setupStartedAt, event, version);
    if (matches.length === 0) return;
    await delay(1000);
  } while (Date.now() < end);
  requireThat(matches.length === 1, "ambiguous surviving Squirrel lifecycle process");
  await stopVerifiedLifecycleProcess(matches[0], exe, setupStartedAt, event, version);
  console.log("[EVENT] stopped verified stale " + version + " lifecycle PID " + matches[0].pid);
}

async function waitProcess(child, timeoutMs) {
  requireThat(Number.isInteger(child.pid) && child.pid > 0, "installer process did not start");
  return new Promise((resolve, reject) => {
    const limit = Math.max(1000, Math.min(timeoutMs, remainingMs()));
    const timer = setTimeout(() => reject(new Error("timeout waiting for verified Setup process")), limit);
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error("verified Setup process failed to start"));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error("verified Setup process returned a failure code"));
    });
  });
}

async function main() {
  const target = guardRunner();
  process.env.TEMP = target.runnerTemp;
  process.env.TMP = target.runnerTemp;
  process.env.TMPDIR = target.runnerTemp;
  requireThat(samePath(os.tmpdir(), target.runnerTemp),
    "Node temp paths did not resolve to the isolated runner directory");
  deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const scratch = path.join(target.runnerTemp, "kreoda-desktop-upgrade-" + crypto.randomUUID());
  let currentApp = null;
  let scratchReady = false;
  let preserveScratch = false;
  try {
    stage = "prepare isolated hosted temp";
    await fsp.mkdir(scratch, { recursive: false });
    scratchReady = true;
    const oldSetup = path.join(scratch, "Kreoda-Setup-0.1.1.exe");
    const profile = path.join(scratch, "profile");

    stage = "download pinned public 0.1.1 installer";
    await downloadPinned(OLD_SETUP_URL, oldSetup, OLD_SETUP_BYTES, OLD_SETUP_SHA256, "public 0.1.1 installer");
    console.log("[EVENT] public installer 0.1.1 bytes=" + OLD_SETUP_BYTES + " sha256=" + OLD_SETUP_SHA256);

    stage = "install public 0.1.1 on empty hosted runner";
    preserveScratch = true;
    const setupStartedAt = Date.now();
    const installer = spawn(oldSetup, ["--silent"], {
      cwd: scratch,
      env: safeChildEnvironment(),
      windowsHide: true,
      stdio: "ignore",
    });
    await waitProcess(installer, 8 * 60 * 1000);
    preserveScratch = false;
    const oldInstall = await waitForInstalledVersion(target.installRoot, OLD_VERSION, false, 8 * 60 * 1000);
    await settleLifecycleProcess(oldInstall.paths.exe, setupStartedAt, "--squirrel-install", OLD_VERSION);
    console.log("[EVENT] Squirrel 0.1.1 package and packages/RELEASES verified");

    stage = "load pinned Playwright and launch installed 0.1.1";
    await fsp.mkdir(profile, { recursive: false });
    const desktopRequire = createRequire(path.join(target.root, "apps", "desktop", "package.json"));
    const { _electron: electron } = desktopRequire("@playwright/test");
    const oldRuntime = await launchPackaged(
      electron,
      oldInstall.paths.exe,
      profile,
      OLD_VERSION,
      oldInstall.paths.asar,
      installUpdateDialogResponder,
    );
    currentApp = oldRuntime.app;
    console.log("[EVENT] packaged runtime " + oldRuntime.identity.version + " home-ready PID=" + oldRuntime.pid);
    const dialogProof = await waitForUpdateDialogs(currentApp);
    requireThat(dialogProof[0].id === "download" && dialogProof[1].id === "install" &&
      dialogProof.every((item) => item.response === 0), "automatic updater dialogs did not match exact allowlist");
    console.log("[EVENT] approved exact signed " + NEW_VERSION + " download dialog");

    stage = "verify actual updater download before install approval";
    const userData = await currentApp.evaluate(({ app }) => app.getPath("userData"));
    requireThat(samePath(userData, profile), "old app did not use the isolated user-data profile");
    const updateSetup = path.join(userData, "updates", "Kreoda-Setup.exe");
    const updateStat = await fsp.stat(updateSetup).catch(() => null);
    requireThat(updateStat?.isFile() && updateStat.size === UPDATE_SETUP_BYTES &&
      await sha256File(updateSetup) === UPDATE_SETUP_SHA256,
    "in-app update installer did not match pinned bytes and SHA256");
    requireThat(!fs.existsSync(versionPaths(target.installRoot, NEW_VERSION).appRoot),
      "0.1.2 appeared before the approved close-to-install action");
    requireThat(inspectVersion(target.installRoot, OLD_VERSION) !== null,
      "0.1.1 package was not still installed before upgrade approval");
    console.log("[EVENT] updater download bytes=" + UPDATE_SETUP_BYTES +
      " sha256=" + UPDATE_SETUP_SHA256 + "; 0.1.2 not installed");

    stage = "approve verified updater install on app close";
    preserveScratch = true;
    await resumeVerifiedInstallDialog(currentApp);
    const upgradeStartedAt = Date.now();
    await currentApp.close();
    currentApp = null;
    console.log("[EVENT] 0.1.1 closed normally; built-in updater launched verified Setup");

    stage = "wait for complete 0.1.2 Squirrel install and hook";
    const newInstall = await waitForInstalledVersion(target.installRoot, NEW_VERSION, true, 15 * 60 * 1000);
    preserveScratch = false;
    requireThat(newInstall.shortcut.modifiedAt >= upgradeStartedAt - 5000,
      "0.1.2 Start Menu hook did not create or refresh its shortcut during this upgrade");
    await settleLifecycleProcess(oldInstall.paths.exe, upgradeStartedAt, "--squirrel-obsolete", OLD_VERSION);
    console.log("[EVENT] Squirrel 0.1.2 app.asar/RELEASES and Start Menu shortcut verified");

    stage = "launch installed 0.1.2 and verify Home";
    const newRuntime = await launchPackaged(electron, newInstall.paths.exe, profile, NEW_VERSION, newInstall.paths.asar);
    currentApp = newRuntime.app;
    console.log("[EVENT] packaged runtime " + newRuntime.identity.version + " home-ready PID=" + newRuntime.pid);
    const finalShortcut = await readStartMenuShortcut(target.installRoot, NEW_VERSION);
    requireThat(finalShortcut !== null, "Start Menu shortcut no longer targets installed 0.1.2 through Squirrel");
    requireThat(finalShortcut.modifiedAt >= upgradeStartedAt - 5000,
      "final Start Menu shortcut is not from this upgrade lifecycle");
    console.log("[EVENT] Start Menu shortcut reads valid for " + NEW_VERSION + ": " + path.basename(finalShortcut.target));
    await currentApp.close();
    currentApp = null;
    console.log("[PASS] real public-installer in-app upgrade completed on hosted Windows x64");
  } finally {
    if (currentApp) await currentApp.close().catch(() => {});
    if (scratchReady && fs.existsSync(scratch) && preserveScratch) {
      console.log("[EVENT] preserving active installer temp until hosted runner teardown");
    } else if (scratchReady && fs.existsSync(scratch)) {
      requireThat(inside(target.runnerTemp, scratch) &&
        path.basename(scratch).startsWith("kreoda-desktop-upgrade-") &&
        !fs.lstatSync(scratch).isSymbolicLink(), "refusing untrusted hosted temp cleanup path");
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "unknown failure";
  console.error("[FAIL] stage=" + stage + " reason=" + message);
  process.exitCode = 1;
});
