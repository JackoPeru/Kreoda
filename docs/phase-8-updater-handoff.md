# Desktop updater and Windows releases

Kreoda Desktop for Windows checks the latest public GitHub release after startup. It verifies the Ed25519 manifest before offering an update, checks the installer’s SHA-256 after download and checks it again before starting the installer. If the user confirms installation, Kreoda starts the setup program after its windows close.

The installed app uses the [Kreoda release feed](https://github.com/JackoPeru/Kreoda/releases/latest/download/kreoda-update.json) and its embedded verification key. Development builds support paired `KREODA_UPDATE_FEED` and `KREODA_UPDATE_PUBKEY` values for an isolated test feed.

## Prepare the release

Update `apps/desktop/package.json` to the new `X.Y.Z` version. Build the real native Release core and run `pnpm --filter @kreoda/desktop build` from the source checkout.

Use PowerShell on the signing PC. The Windows SDK supplies `signtool.exe`. The code signing certificate and private key must be in `Cert:\CurrentUser\My`. Keep the separate Ed25519 key as CurrentUser DPAPI-protected PKCS#8 DER in the workspace’s `.codex/desktop-release-signing` directory, which Git ignores.

Set the paths and the certificate thumbprint for your machine. The workspace is the main Kreoda folder and can contain the source checkout as a nested worktree. The output parent and the workspace’s `.codex/tmp` directory must exist. Choose a new output directory.

```powershell
$workspace = 'C:\path\to\Kreoda'
$signtool = 'C:\path\to\Windows SDK\x64\signtool.exe'
$thumbprint = 'YOUR_40_HEX_CERTIFICATE_THUMBPRINT'
$output = Join-Path $workspace '.artifacts\desktop-release-vX.Y.Z'
$keyFile = Join-Path $workspace '.codex\desktop-release-signing\update-key.dpapi'

Add-Type -AssemblyName System.Security
$key = [Security.Cryptography.ProtectedData]::Unprotect(
  [IO.File]::ReadAllBytes($keyFile),
  $null,
  [Security.Cryptography.DataProtectionScope]::CurrentUser
)
try {
  [Convert]::ToBase64String($key) |
    node scripts/prepare-desktop-update.mjs $workspace $signtool $thumbprint $output
  if ($LASTEXITCODE -ne 0) { throw 'Desktop release preparation failed.' }
} finally {
  [Array]::Clear($key, 0, $key.Length)
}
```

The command signs and timestamps `Kreoda.exe` and the Squirrel installer. It then uses `scripts/sign-desktop-update.mjs` to sign the manifest with the key that matches the embedded verifier. The output contains `Kreoda-Setup.exe` and `kreoda-update.json`. The signing PC keeps the key and deletes the packaging scratch directory.

The Authenticode certificate may be a private self-signed certificate. Windows may show a publisher warning for that certificate. Kreoda’s manifest signature provides independent verification for updates.

## Publish and verify

Create a draft GitHub release tagged `vX.Y.Z` at the commit used for the build. Upload the two output files, compare their SHA-256 hashes with the uploaded asset digests, then publish the release as Latest. The version, installer URL and hash are signed together. A rebuild requires a fresh manifest for those bytes.

After publication, check the signed feed and installer from an installed previous version. The first release with the built-in updater requires a one-time installer launch. [Windows upgrade verification for 0.1.1 → 0.1.2](https://github.com/JackoPeru/Kreoda/actions/runs/47333208308)
