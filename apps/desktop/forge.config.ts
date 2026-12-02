import type {
  ForgeConfig,
  ForgePackagerOptions,
} from "@electron-forge/shared-types";
import { MakerSquirrel, type MakerSquirrelConfig } from "@electron-forge/maker-squirrel";
import { MakerZIP } from "@electron-forge/maker-zip";
import { AutoUnpackNativesPlugin } from "@electron-forge/plugin-auto-unpack-natives";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = path.dirname(fileURLToPath(import.meta.url));
const nativeBuildDir = path.resolve(
  desktopRoot,
  "../../native/kreoda-core/build",
);
const nativeReleaseDir = path.join(nativeBuildDir, "Release");
const windowsRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
const windowsPowerShellPath = path.join(
  windowsRoot,
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);
const windowsPowerShellModules = path.join(
  windowsRoot,
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "Modules",
);
const signingThumbprintValue = process.env.KREODA_WINDOWS_SIGNING_THUMBPRINT;
const signingThumbprint =
  signingThumbprintValue === undefined
    ? undefined
    : /^[\da-f]{40}$/i.test(signingThumbprintValue)
      ? signingThumbprintValue.toUpperCase()
      : (() => {
          throw new Error(
            "KREODA_WINDOWS_SIGNING_THUMBPRINT must be exactly 40 hexadecimal characters.",
          );
        })();
if (signingThumbprint) {
  if (
    process.env.WINDOWS_CERTIFICATE_FILE ||
    process.env.WINDOWS_CERTIFICATE_PASSWORD
  ) {
    throw new Error(
      "Windows release signing uses CurrentUser\\My; remove legacy certificate-file signing environment variables.",
    );
  }

  // Squirrel.Windows uses os.tmpdir() for its staging copy.
  const signingTempDir = path.resolve(desktopRoot, "../../.codex/tmp");
  fs.mkdirSync(signingTempDir, { recursive: true });
  process.env.TEMP = signingTempDir;
  process.env.TMP = signingTempDir;
  process.env.TMPDIR = signingTempDir;
}

type WindowsSigningOptions = Exclude<
  NonNullable<ForgePackagerOptions["windowsSign"]>,
  true
>;
type WindowsSigningHash = NonNullable<WindowsSigningOptions["hashes"]>[number];

const windowsSign: WindowsSigningOptions | undefined = signingThumbprint
  ? {
      automaticallySelectCertificate: false,
      hashes: ["sha256" as WindowsSigningHash],
      signWithParams: ["/sha1", signingThumbprint, "/s", "MY"],
      timestampServer: "http://timestamp.digicert.com",
    }
  : undefined;

const fileVerificationScript = `
$ErrorActionPreference = 'Stop'
try {
  $signature = Get-AuthenticodeSignature -LiteralPath $env:KREODA_AUTHENTICODE_FILE
  $valid = $signature.Status -eq [System.Management.Automation.SignatureStatus]::Valid -and
    $null -ne $signature.SignerCertificate -and
    $signature.SignerCertificate.Thumbprint -ieq $env:KREODA_AUTHENTICODE_THUMBPRINT -and
    $null -ne $signature.TimeStamperCertificate
} catch { $valid = $false }
if (-not $valid) { exit 1 }
exit 0
`;

const archiveExtractionScript = `
$ErrorActionPreference = 'Stop'
$archive = $null
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::OpenRead($env:KREODA_AUTHENTICODE_ARCHIVE)
  $entries = @($archive.Entries | Where-Object { [System.IO.Path]::GetFileName($_.FullName) -ieq 'Kreoda.exe' })
  if ($entries.Count -eq 0) { throw 'Kreoda.exe missing from archive' }
  foreach ($entry in $entries) {
    $file = Join-Path $env:KREODA_AUTHENTICODE_TEMP ([guid]::NewGuid().ToString() + '.exe')
    $input = $entry.Open()
    try {
      $output = [System.IO.File]::Open($file, [System.IO.FileMode]::CreateNew)
      try { $input.CopyTo($output) } finally { $output.Dispose() }
    } finally { $input.Dispose() }
  }
} catch { exit 1 } finally { if ($archive) { $archive.Dispose() } }
exit 0
`;

async function runPowerShellVerification(
  script: string,
  env: NodeJS.ProcessEnv,
  failureMessage = "Authenticode signature, signer, or timestamp verification failed.",
): Promise<void> {
  const child = spawn(
    windowsPowerShellPath,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      env: { ...env, PSModulePath: windowsPowerShellModules },
      stdio: "ignore",
      windowsHide: true,
    },
  );
  await new Promise<void>((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 60_000);
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error(failureMessage));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut) resolve();
      else reject(new Error(failureMessage));
    });
  });
}

async function verifySignedFile(filePath: string): Promise<void> {
  await runPowerShellVerification(fileVerificationScript, {
    ...process.env,
    KREODA_AUTHENTICODE_FILE: filePath,
    KREODA_AUTHENTICODE_THUMBPRINT: signingThumbprint!,
  });
}

async function verifySignedArchive(archivePath: string): Promise<void> {
  const tempRoot = path.resolve(desktopRoot, "../../.codex/tmp");
  const tempDir = await fs.promises.mkdtemp(path.join(tempRoot, "authenticode-"));
  try {
    await runPowerShellVerification(
      archiveExtractionScript,
      {
        ...process.env,
        KREODA_AUTHENTICODE_ARCHIVE: archivePath,
        KREODA_AUTHENTICODE_TEMP: tempDir,
      },
      "Windows make archive inspection failed.",
    );
    const extractedFiles = (await fs.promises.readdir(tempDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".exe"))
      .map((entry) => path.join(tempDir, entry.name));
    if (extractedFiles.length === 0) {
      throw new Error("Windows make archive contains no Kreoda.exe to verify.");
    }
    await Promise.all(extractedFiles.map(verifySignedFile));
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

async function verifyWindowsMakeArtifacts(
  makeResults: { artifacts: string[]; platform: string }[],
): Promise<void> {
  const artifacts = makeResults
    .filter((result) => result.platform === "win32")
    .flatMap((result) => result.artifacts);
  const signedFiles = artifacts.filter((artifact) =>
    [".exe", ".msi"].includes(path.extname(artifact).toLowerCase()),
  );
  const signedArchives = artifacts.filter((artifact) =>
    [".zip", ".nupkg"].includes(path.extname(artifact).toLowerCase()),
  );
  if (!signedFiles.some((artifact) => /setup\.exe$/i.test(artifact))) {
    throw new Error("Windows make did not produce the expected signed Setup.exe artifact.");
  }
  if (!signedArchives.some((artifact) => path.extname(artifact).toLowerCase() === ".zip")) {
    throw new Error("Windows make did not produce the expected ZIP artifact.");
  }

  await Promise.all(signedFiles.map(verifySignedFile));
  await Promise.all(signedArchives.map(verifySignedArchive));
}

function getWindowsCoreResources(): string[] {
  if (process.platform !== "win32") {
    throw new Error("Windows packaging requires the Windows OCCT core build.");
  }

  const cachePath = path.join(nativeBuildDir, "CMakeCache.txt");
  if (!fs.existsSync(cachePath)) {
    throw new Error(`Native core build cache not found: ${cachePath}`);
  }
  const cache = fs.readFileSync(cachePath, "utf8");
  if (/^KREODA_CRASH_TEST_BARRIERS:BOOL=ON$/m.test(cache)) {
    throw new Error("Refusing to package a core built with crash test barriers.");
  }
  if (
    !/^WITH_OCCT:BOOL=ON$/m.test(cache) ||
    !/^KREODA_ALLOW_STUB_CORE:BOOL=OFF$/m.test(cache)
  ) {
    throw new Error(
      "Refusing to package Kreoda without the real OCCT core " +
        "(WITH_OCCT=ON and KREODA_ALLOW_STUB_CORE=OFF are required).",
    );
  }

  const corePath = path.join(nativeReleaseDir, "kreoda-core.exe");
  if (!fs.existsSync(corePath)) {
    throw new Error(`Real native core executable not found: ${corePath}`);
  }

  const runtimeDlls = fs
    .readdirSync(nativeReleaseDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".dll"))
    .map((entry) => path.join(nativeReleaseDir, entry.name))
    .sort();
  const requiredOcctDlls = [
    "TKernel.dll",
    "TKBRep.dll",
    "TKGeomAlgo.dll",
    "TKFillet.dll",
  ];
  const requiredMsvcDlls = [
    "msvcp140.dll",
    "msvcp140_2.dll",
    "vcruntime140.dll",
    "vcruntime140_1.dll",
  ];
  const runtimeNames = new Set(
    runtimeDlls.map((dllPath) => path.basename(dllPath).toLowerCase()),
  );
  const missingRuntimeDlls = [...requiredOcctDlls, ...requiredMsvcDlls].filter(
    (name) => !runtimeNames.has(name.toLowerCase()),
  );
  if (missingRuntimeDlls.length > 0) {
    throw new Error(
      `Required OCCT/MSVC runtime DLLs not found in ${nativeReleaseDir}: ` +
        missingRuntimeDlls.join(", "),
    );
  }
  const debugMsvcDlls = runtimeDlls
    .map((dllPath) => path.basename(dllPath))
    .filter((name) => /^(msvcp|vcruntime|concrt)140.*d\.dll$/i.test(name));
  if (debugMsvcDlls.length > 0) {
    throw new Error(
      `Refusing to package debug MSVC runtime DLLs: ${debugMsvcDlls.join(", ")}`,
    );
  }

  return [corePath, ...runtimeDlls];
}

// Packaging only — renderer/main/preload are built by `vite build` scripts
// below (Vite 8). Forge makers handle Squirrel/ZIP distribution (§59).
const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    // pnpm's isolated linker uses Windows junctions for package entries.
    // Copy their targets into the bundle instead of recreating restricted links.
    derefSymlinks: true,
    // Product identity: installers and executables ship as Kreoda.
    name: "Kreoda",
    ...(windowsSign ? { windowsSign: { ...windowsSign, continueOnError: false } } : {}),
    // Kreoda mark (apps/desktop/assets/icon.ico + platform siblings).
    icon: "./assets/icon",
    // Keep the sidecar and its OCCT/runtime DLL set beside each other in resources/.
    // The guard rejects a missing or explicitly stub-configured native build.
    extraResource: [
      ...getWindowsCoreResources(),
      // Attribution must ship inside the installed app, not only in git.
      path.resolve(desktopRoot, "../../THIRD-PARTY-NOTICES.md"),
    ],
  },
  rebuildConfig: {},
  makers: [
    new MakerSquirrel({
      name: "kreoda",
      authors: "Kreoda",
      description:
        "Kreoda — hybrid native/web desktop CAD with an OpenCascade geometry engine.",
      setupIcon: "./assets/icon.ico",
      ...(windowsSign
        ? {
            // Packager resolves windows-sign's ESM declarations; Winstaller uses CJS.
            windowsSign: windowsSign as unknown as MakerSquirrelConfig["windowsSign"],
          }
        : {}),
      additionalFiles: [
        { src: "LICENSES.chromium.html", target: "lib/net45" },
      ],
    } as MakerSquirrelConfig & {
      additionalFiles: { src: string; target: string }[];
    }),
    // This checkout currently ships a real Windows OCCT sidecar only.
    new MakerZIP({}, ["win32"]),
  ],
  plugins: [new AutoUnpackNativesPlugin({})],
  ...(signingThumbprint
    ? {
        hooks: {
          postPackage: async (_forgeConfig, packageResult) => {
            if (packageResult.platform !== "win32") return;
            if (packageResult.outputPaths.length === 0) {
              throw new Error("Windows package produced no output paths to verify.");
            }
            await Promise.all(
              packageResult.outputPaths.map((outputPath) =>
                verifySignedFile(path.join(outputPath, "Kreoda.exe")),
              ),
            );
          },
          postMake: async (_forgeConfig, makeResults) => {
            await verifyWindowsMakeArtifacts(makeResults);
          },
        },
      }
    : {}),
};

export default config;
