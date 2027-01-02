import { execFileSync } from 'node:child_process'
import { constants, lstatSync } from 'node:fs'
import { join } from 'node:path'

// Require actual POSIX capabilities rather than a particular host OS. Android
// needs a private directory, not shared storage that emulates permissions.
export function canCheckDevice(platform, flags = constants, host = process) {
  if (platform === 'win32') return true // Account and ACLs checked together below.
  if (!flags.O_NOFOLLOW || !flags.O_NONBLOCK) return false
  const uid = host.getuid?.()
  return Number.isSafeInteger(uid) && uid > 0 && uid === host.geteuid?.()
}

// Windows mode bits do not describe the account or DACL. Paths are data, never
// interpolated into the command. Check the whole chain, including both files.
const inspectWindows = String.raw`
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$user = $identity.User.Value
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
    $identity.IsAnonymous -or $identity.IsGuest -or $user -in 'S-1-5-18','S-1-5-19','S-1-5-20') { exit 1 }
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
$read = [int][Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [int][Security.AccessControl.FileSystemRights]::Synchronize
$paths = $env:CHECK_PATHS -split '\n'
$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($paths[0]))
if ($drive.DriveType -ne 'Fixed') { exit 1 }
for ($i = 0; $i -lt $paths.Length; $i++) {
  $path = $paths[$i]
  if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
  $private = $i -ge $paths.Length - 3
  $acl = if ($i -lt $paths.Length - 2) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $descriptor.DiscretionaryAcl -or $descriptor.Owner.Value -notin $trusted -or
      ($private -and $descriptor.Owner.Value -ne $user)) { exit 1 }
  foreach ($entry in $descriptor.DiscretionaryAcl) {
    if ($entry.AceType -eq 'AccessDenied') { continue }
    if ($entry.AceType -ne 'AccessAllowed') { exit 1 }
    if ($entry.SecurityIdentifier.Value -notin $trusted -and
        ($private -or ($entry.AccessMask -band (-bnot $read)))) { exit 1 }
  }
}
if ($drive.DriveFormat -eq 'NTFS') { [Console]::Write('ntfs') } else { [Console]::Write('ok') }`

// One embedding query may span several batches. Reuse only an unchanged ACL
// check briefly; NTFS changes ctime on DACL updates. Never cache file contents,
// the opt-in, or the launcher's digest. Recheck the snapshot after the reads.
let recent
export function verifyWindows(paths) {
  const { SystemRoot } = process.env
  if (![SystemRoot, ...paths].every(path => /^[a-z]:\\/iu.test(path) && !/[\r\n]/u.test(path))) throw Error()
  const snapshot = () => paths.map((path, i) => {
    const stat = lstatSync(path, { bigint: true })
    if (i < paths.length - 2 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) throw Error()
    return [path, stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(':')
  }).join('\n')
  const key = snapshot()
  if (recent?.key !== key || performance.now() >= recent.until) {
    const system = join(SystemRoot, 'System32')
    const result = execFileSync(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inspectWindows], {
        cwd: system, env: { SystemRoot, PATH: system, CHECK_PATHS: paths.join('\n') },
        timeout: 2500, maxBuffer: 4096, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      })
    if (!['ok', 'ntfs'].includes(result) || snapshot() !== key) throw Error()
    if (result === 'ntfs') recent = { key, until: performance.now() + 5000 }
  }
  return () => snapshot() === key
}

// macOS extended ACL grants can add permissions beyond the POSIX mode bits.
export function verifyMac(paths) {
  const listing = execFileSync('/bin/ls', ['-ldne', ...paths], {
    env: { LC_ALL: 'C' }, timeout: 1000, maxBuffer: 32768, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (/^\s*\d+:.*\ballow\b/mu.test(listing)) throw Error()
}
