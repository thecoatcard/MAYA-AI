param(
  [Parameter(Mandatory)] [string] $SourcePath,
  [Parameter(Mandatory)] [string] $WrapperPath
)
$ErrorActionPreference = 'Stop'
$sha = '6f383e5cee49cd7073f106877e56708e40efb8ad'
$tree = '297dfe99b16caa01a7b4f5818294599e9320ddc3'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $env:RUNNER_TEMP) {
  throw 'Run only on a disposable GitHub-hosted Windows runner, never on a connected workstation.'
}
if ((git -C "$SourcePath" rev-parse HEAD).Trim() -cne $sha -or
    (git -C "$SourcePath" rev-parse 'HEAD^{tree}').Trim() -cne $tree) { throw 'Wrong application source revision or tree.' }
$changes = @(git -C "$WrapperPath" diff --name-only $sha HEAD)
if (Compare-Object $changes @('.github/scripts/verify-maya-021-upgrade.ps1', '.github/workflows/maya-021-upgrade-review.yml')) {
  throw 'Review branch must add only its verification wrapper.'
}
$root = Join-Path (Resolve-Path -LiteralPath $env:RUNNER_TEMP) ('maya-upgrade-' + [Guid]::NewGuid().ToString('N').Substring(0,10))
if ($root -match '\s') { throw 'Expected a short runner scratch path without spaces.' }
$stage = Join-Path $root 'stage'
$target = Join-Path $root 'test-install'
$profile = Join-Path $root 'profile'
[IO.Directory]::CreateDirectory($root) | Out-Null
foreach ($p in @($profile, (Join-Path $profile 'userData'))) { [IO.Directory]::CreateDirectory($p) | Out-Null }
$info = Get-Content -LiteralPath (Join-Path $SourcePath 'apps/desktop/package.json') -Raw | ConvertFrom-Json
if ($info.version -cne '0.2.1' -or $info.build.appId -cne 'ai.coatcard.maya' -or $info.build.win.signAndEditExecutable -ne $false) {
  throw 'Unexpected public package identity or signing config.'
}

function Download($url, $file, $sha256) {
  curl.exe --silent --show-error --fail --location "$url" --output "$file"
  if ($LASTEXITCODE -or (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ine $sha256) { throw 'Pinned download failed integrity verification.' }
}
function Check-Feed($feed, $installer, $version) {
  $name = Split-Path -Leaf $installer
  $bytes = (Get-Item -LiteralPath $installer).Length
  $hash = [Convert]::ToBase64String([Convert]::FromHexString((Get-FileHash -Algorithm SHA512 -LiteralPath $installer).Hash))
  $raw = Get-Content -LiteralPath $feed -Raw
  if ($raw -notmatch ('(?m)^version:\s*'+[regex]::Escape($version)+'\s*$') -or
      $raw -notmatch ('(?m)^path:\s*'+[regex]::Escape($name)+'\s*$') -or
      $raw -notmatch ('(?m)^\s+- url:\s*'+[regex]::Escape($name)+'\s*$') -or
      $raw -notmatch ('(?m)^sha512:\s*'+[regex]::Escape($hash)+'\s*$') -or
      $raw -notmatch ('(?m)^\s+sha512:\s*'+[regex]::Escape($hash)+'\s*$') -or
      $raw -notmatch "(?m)^\s+size:\s*$bytes\s*$") { throw 'Updater metadata does not match the installer.' }
  if ((Get-Item -LiteralPath ($installer+'.blockmap')).Length -le 0) { throw 'Updater blockmap missing or empty.' }
}
$baselineUrl = 'https://github.com/thecoatcard/MAYA-AI/releases/download/v0.2.0'
$old = Join-Path $root 'Maya-AI-Setup-0.2.0-x64.exe'
$oldFeed = Join-Path $root 'stable-0.2.0.yml'
Download "$baselineUrl/Maya-AI-Setup-0.2.0-x64.exe" $old '53be52e3c400d404b488ceae1a8d8f4692ea881d5ae2d9066ed063e45874ccce'
Download "$baselineUrl/Maya-AI-Setup-0.2.0-x64.exe.blockmap" ($old+'.blockmap') '4283c52a32d4db7ee611ac60ef77afce31f7cd69ffc29ac7e6bfa5f88b4f6422'
Download "$baselineUrl/latest.yml" $oldFeed '3f482c49f5c9f94ac6b5da69b629089c62eecd3f87cc8c720795998b75ac7f04'
Check-Feed $oldFeed $old '0.2.0'
$electronZip = Join-Path $root 'electron-v45.3.3-win32-x64.zip'
Download 'https://github.com/electron/electron/releases/download/v45.3.3/electron-v45.3.3-win32-x64.zip' $electronZip '49dd2d3875944f08de03d34595cd30093c588b9edcabb41a0ac481028a3a5a8a'

Set-Location -LiteralPath $SourcePath
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
$env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
pnpm install --frozen-lockfile --ignore-scripts
if ($LASTEXITCODE) { throw 'Lockfile dependency restore failed.' }
pnpm --filter '@coatcard/desktop' build
if ($LASTEXITCODE) { throw 'Desktop build failed.' }
pnpm --filter '@coatcard/desktop' --prod deploy "$stage" --prefer-offline --ignore-scripts
if ($LASTEXITCODE) { throw 'Desktop package staging failed.' }
foreach ($name in @('.env', '.env.local', 'secrets.json', 'native-live.vault')) {
  if (Test-Path -LiteralPath (Join-Path $stage $name)) { throw 'Private input must not be copied to staging.' }
}
pnpm --filter '@coatcard/desktop' exec electron-builder --projectDir "$stage" --win nsis --x64 --publish never "--config.electronDist=$electronZip"
if ($LASTEXITCODE) { throw 'Windows installer build failed.' }
$files = Join-Path $stage 'release'
$candidate = Join-Path $files 'Maya-AI-Setup-0.2.1-x64.exe'
Check-Feed (Join-Path $files 'latest.yml') $candidate '0.2.1'
if ((Get-AuthenticodeSignature -LiteralPath $candidate).Status -ne (Get-AuthenticodeSignature -LiteralPath $old).Status) {
  throw 'Unexpected change in installer signature status.'
}

function Install-Isolated($file) {
  # This writes only to a disposable Windows runner. Never run on the user's host.
  $p = Start-Process -FilePath $file -ArgumentList @('/S', "/D=$target") -WindowStyle Hidden -Wait -PassThru
  if ($p.ExitCode -ne 0) { throw 'Installer exit was nonzero.' }
}
function Check-Installed($expected) {
  $resources = Join-Path $target 'resources'
  $version = (Get-Content -LiteralPath (Join-Path $resources 'app/package.json') -Raw | ConvertFrom-Json).version
  if ($version -cne $expected) { throw "Unexpected installed app version: $version" }
  $feed = Get-Content -LiteralPath (Join-Path $resources 'app-update.yml') -Raw
  foreach ($pat in @('(?m)^provider:\s*github\s*$', '(?m)^owner:\s*thecoatcard\s*$', '(?m)^repo:\s*MAYA-AI\s*$')) {
    if ($feed -notmatch $pat) { throw 'Installed app updater destination changed.' }
  }
}
function Smoke-Isolated {
  $env:MAYA_QA_PROFILE = $profile
  $env:MAYA_QA_APP = Join-Path $target 'Maya AI.exe'
  @'
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
const root = process.env.MAYA_QA_PROFILE;
const exe = process.env.MAYA_QA_APP;
const chromeProfile = join(root, 'userData');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(Path|SystemRoot|SystemDrive|ComSpec|PATHEXT|ProgramFiles(?:\(x86\))?|ProgramData|NUMBER_OF_PROCESSORS|OS)$/i.test(k)));
for (const name of ['roaming', 'local', 'tmp']) mkdirSync(join(root, name), { recursive: true });
Object.assign(env, {
  HOME: root, USERPROFILE: root, APPDATA: join(root, 'roaming'), LOCALAPPDATA: join(root, 'local'), TEMP: join(root, 'tmp'), TMP: join(root, 'tmp'),
  COATCARD_SMOKE: '1', COATCARD_SMOKE_OFFLINE: '1',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1',
});
const run = spawnSync(exe, [
  '--user-data-dir=' + chromeProfile,
  '--proxy-server=http://127.0.0.1:1',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost',
], { cwd: dirname(exe), env, encoding: 'utf8', windowsHide: true, timeout: 90000 });
if (run.status !== 0 || !run.stdout?.includes('SMOKE composio: bridge checked')) {
  console.error('Offline smoke failed:', run.error?.code ?? run.status);
  process.exit(1);
}
console.log('Offline packaged bridge smoke passed (synthetic profile only).');
'@ | node --input-type=module -
  if ($LASTEXITCODE) { throw 'Installed smoke failed.' }
}

Install-Isolated $old
Check-Installed '0.2.0'
Smoke-Isolated
$marker = Join-Path $profile 'userData/maya-upgrade-fixture.txt'
[IO.File]::WriteAllText($marker, 'synthetic prior-profile marker')
$before = (Get-FileHash -LiteralPath $marker -Algorithm SHA256).Hash
Install-Isolated $candidate
Check-Installed '0.2.1'
Smoke-Isolated
if ((Get-FileHash -LiteralPath $marker -Algorithm SHA256).Hash -cne $before) { throw 'Existing app profile changed during upgrade.' }
Write-Host "Source $sha / tree $tree; verified 0.2.0 -> 0.2.1 installed upgrade, stable feed digests, and preserved synthetic profile."
Get-FileHash -Algorithm SHA256 -LiteralPath $candidate,($candidate+'.blockmap'),(Join-Path $files 'latest.yml') | Format-Table Hash

# This directory is created only after every validation above passed.
$export = Join-Path (Resolve-Path -LiteralPath $env:RUNNER_TEMP) 'maya-validated-6f383e5'
if (Test-Path -LiteralPath $export) { throw 'Unexpected pre-existing artifact directory.' }
[IO.Directory]::CreateDirectory($export) | Out-Null
$approved = @($candidate, ($candidate+'.blockmap'), (Join-Path $files 'latest.yml'))
$digests = foreach ($asset in $approved) {
  $leaf = Split-Path -Leaf $asset
  $out = Join-Path $export $leaf
  Copy-Item -LiteralPath $asset -Destination $out
  $original = (Get-FileHash -Algorithm SHA256 -LiteralPath $asset).Hash
  $copied = (Get-FileHash -Algorithm SHA256 -LiteralPath $out).Hash
  if ($original -cne $copied) { throw 'Artifact copy changed validated bytes.' }
  "$($copied.ToLowerInvariant())  $leaf"
}
[IO.File]::WriteAllLines((Join-Path $export 'SHA256SUMS.txt'), [string[]]$digests, [Text.UTF8Encoding]::new($false))
