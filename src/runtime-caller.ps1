$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
[Environment]::SetEnvironmentVariable('MEMOBOT_GITHUB_TOKEN', $null, 'Process')

function Assert-Path([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path.Substring(2).Contains(':') -or
        ![string]::Equals($Path, [IO.Path]::GetFullPath($Path), [StringComparison]::OrdinalIgnoreCase)) { throw 'path' }
    $part = $Path
    while ($part) {
        if (($part.EndsWith('.') -or $part.EndsWith(' ')) -or
            ([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint)) { throw 'path' }
        $part = [IO.Path]::GetDirectoryName($part)
    }
}

function Assert-Private([string]$Path, [bool]$IsDirectory) {
    Assert-Path $Path
    $sid = [Security.Principal.SecurityIdentifier]
    $allowed = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
    if ($IsDirectory) {
        $acl = [IO.Directory]::GetAccessControl($Path)
        if (!$acl.AreAccessRulesProtected) { throw 'permissions' }
    } else {
        $acl = [IO.File]::GetAccessControl($Path)
    }
    if ($acl.GetOwner($sid).Value -notin $allowed) { throw 'permissions' }
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    if ($null -eq $descriptor.DiscretionaryAcl -or !$descriptor.DiscretionaryAcl.Count) { throw 'permissions' }
    foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { throw 'permissions' }
    }
}

function Open-Pinned([string]$Path, [string]$Digest) {
    Assert-Path $Path
    if ($Digest -cnotmatch '^[0-9a-f]{64}\z') { throw 'pin' }
    $stream = [IO.File]::Open($Path, 'Open', 'Read', 'Read')
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $hex = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
        if ($hex -cne $Digest) { throw 'pin' }
    } catch {
        $stream.Dispose()
        throw
    } finally { $hash.Dispose() }
    # FileShare.Read prevents replacement between verification and CreateProcess.
    return $stream
}

function Quote-Argument([string]$Value) {
    if ($Value.IndexOf([char]0) -ge 0) { throw 'argument' }
    $text = [Text.StringBuilder]::new()
    [void]$text.Append('"')
    $slashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq '\') {
            $slashes++
        } elseif ($character -eq '"') {
            [void]$text.Append([char]'\', 2 * $slashes + 1).Append('"')
            $slashes = 0
        } else {
            [void]$text.Append([char]'\', $slashes).Append($character)
            $slashes = 0
        }
    }
    return $text.Append([char]'\', 2 * $slashes).Append('"').ToString()
}

function Invoke-Launcher([string[]]$Arguments, [bool]$Silent, [string]$Token, [string]$Agent, [string]$Role) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.UseShellExecute = $false
    $info.FileName = $pins.node
    $info.WorkingDirectory = $PSScriptRoot
    $quoted = foreach ($item in (@($launcher) + $Arguments)) { Quote-Argument $item }
    $info.Arguments = $quoted -join ' '
    $info.EnvironmentVariables.Clear()
    $system = [IO.Path]::GetDirectoryName([Environment]::SystemDirectory)
    $info.EnvironmentVariables['SystemRoot'] = $system
    $info.EnvironmentVariables['WINDIR'] = $system
    if ($Agent) {
        $info.EnvironmentVariables['MEMOBOT_AGENT_ID'] = $Agent
        $info.EnvironmentVariables['MEMOBOT_ROLE'] = $Role
    }
    if ($Token) { $info.EnvironmentVariables['MEMOBOT_GITHUB_TOKEN'] = $Token }
    $info.RedirectStandardOutput = $Silent
    $info.RedirectStandardError = $Silent
    $info.RedirectStandardInput = $Silent
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $info
    try {
        if (!$process.Start()) { throw 'start' }
        $info.EnvironmentVariables.Remove('MEMOBOT_GITHUB_TOKEN')
        if ($Silent) {
            $process.StandardInput.Close()
            $out = $process.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
            $err = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        }
        $process.WaitForExit()
        if ($Silent) { [Threading.Tasks.Task]::WaitAll(@($out, $err)) }
        return $process.ExitCode
    } finally {
        $info.EnvironmentVariables.Remove('MEMOBOT_GITHUB_TOKEN')
        $process.Dispose()
    }
}

function Assert-Token([string]$Value) {
    if ($Value -cnotmatch '^github_pat_[A-Za-z0-9_]{20,512}\z') { throw 'token' }
}

function Save-Vault {
    if ([Console]::IsInputRedirected) { throw 'interactive console required' }
    $secure = Microsoft.PowerShell.Utility\Read-Host -Prompt 'GitHub fine-grained token' -AsSecureString
    $ptr = [IntPtr]::Zero
    $temporary = [IO.Path]::Combine($PSScriptRoot, [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
        Assert-Token $value
        $clear = [Text.Encoding]::UTF8.GetBytes($value)
        $encrypted = [Security.Cryptography.ProtectedData]::Protect($clear, $entropy, 'CurrentUser')
        $stream = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
        try { $stream.Write($encrypted, 0, $encrypted.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        Assert-Private $temporary $false
        if ([IO.File]::Exists($vault)) {
            Assert-Private $vault $false
            [IO.File]::Replace($temporary, $vault, [NullString]::Value)
        } else { [IO.File]::Move($temporary, $vault) }
    } finally {
        if ($clear) { [Array]::Clear($clear, 0, $clear.Length) }
        if ($ptr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
        $secure.Dispose()
        $value = $null
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
}

function Read-Vault {
    Assert-Private $vault $false
    $file = [IO.FileInfo]::new($vault)
    if ($file.Length -le 0 -or $file.Length -gt 16384) { throw 'vault' }
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($vault), $entropy, 'CurrentUser')
    try {
        $value = [Text.UTF8Encoding]::new($false, $true).GetString($bytes)
        Assert-Token $value
        return $value
    } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
}

$result = 1
try {
    [string[]]$items = @($args)
    if ($items.Length -eq 0) { throw 'command' }
    $command = $items[0]
    if ($command -cnotin @('mcp', 'sync', 'vault-store', 'collect', 'routine', 'upgrade', 'uninstall', '--help', '--preflight')) { throw 'command' }
    if ($command -cin @('vault-store', '--preflight') -and $items.Length -ne 1) { throw 'command' }
    $agent = $null
    $role = $null
    if ($command -ceq 'mcp') {
        if ($items.Length -notin @(3, 5) -or $items[1] -cne '--agent-id' -or
            $items[2] -cnotmatch '^[a-z0-9][a-z0-9_-]{0,63}\z') { throw 'agent' }
        $agent = $items[2]
        $role = 'read-only'
        if ($items.Length -eq 5) {
            if ($items[3] -cne '--role' -or $items[4] -cnotin @('read-only', 'agent', 'admin')) { throw 'role' }
            $role = $items[4]
        }
        $items = @('mcp')
    }
    $configJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__MEMOBOT_NODE_JSON_B64__'))
    $pins = Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject $configJson
    if ($pins.installationId -cnotmatch '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z') { throw 'identity' }
    $launcher = [IO.Path]::Combine($PSScriptRoot, 'launcher.cjs')
    $stateFile = [IO.Path]::Combine($PSScriptRoot, 'installation.json')
    Assert-Private $PSScriptRoot $true
    Assert-Private $PSCommandPath $false
    Assert-Private $stateFile $false
    Assert-Private $launcher $false
    $nodeHandle = Open-Pinned $pins.node $pins.nodeSha256
    $launcherHandle = Open-Pinned $launcher $pins.launcherSha256
    if ([IO.FileInfo]::new($stateFile).Length -gt 32768) { throw 'state' }
    $state = Microsoft.PowerShell.Utility\ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($stateFile))
    if ($state.installationId -cne $pins.installationId) { throw 'identity' }
    $preflight = Invoke-Launcher @('--preflight') $true '' '' ''
    if ($preflight -ne 0) { throw 'preflight' }
    if ($command -cin @('vault-store', 'mcp', 'sync')) {
        [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
        $vault = [IO.Path]::Combine($PSScriptRoot, 'runtime-token.dpapi')
        $entropy = [Text.Encoding]::UTF8.GetBytes('memobotserv:runtime:' + $pins.installationId)
    }
    if ($command -ceq 'vault-store') {
        Save-Vault
        $result = 0
    } elseif ($command -ceq '--preflight') {
        $result = 0
    } else {
        $credential = if ($command -cin @('sync', 'mcp')) { Read-Vault } else { '' }
        $result = Invoke-Launcher $items $false $credential $agent $role
    }
} catch {
    [Console]::Error.WriteLine('{"status":"failed","code":"RUNTIME_CALLER_FAILED"}')
} finally {
    $credential = $null
    if ($launcherHandle) { $launcherHandle.Dispose() }
    if ($nodeHandle) { $nodeHandle.Dispose() }
}
exit $result
