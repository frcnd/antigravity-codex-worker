param(
    [string]$TargetDir = (Join-Path $HOME '.gemini\config\plugins\codex-subagent'),
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$comparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
$recordName = '.codex-subagent-install.json'
$packageRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$target = [IO.Path]::GetFullPath($TargetDir)

function Get-FullPath([string]$Path) { return [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar) }

function Test-SamePath([string]$Left, [string]$Right) { return [string]::Equals((Get-FullPath $Left), (Get-FullPath $Right), $comparison) }

function Test-PathWithin([string]$Child, [string]$Parent) {
    $childPath = Get-FullPath $Child
    $parentPath = Get-FullPath $Parent
    return $childPath.StartsWith($parentPath + [IO.Path]::DirectorySeparatorChar, $comparison)
}

function Convert-ToForwardSlash([string]$Path) { return $Path.Replace([IO.Path]::DirectorySeparatorChar, '/') }

function Write-Utf8Atomic([string]$Path, [string]$Content) {
    $directory = Split-Path -Path $Path -Parent
    $null = New-Item -ItemType Directory -Path $directory -Force
    $temporaryPath = "$Path.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::WriteAllText($temporaryPath, $Content, $utf8)
        [IO.File]::Move($temporaryPath, $Path, $true)
    }
    finally {
        if (Test-Path -LiteralPath $temporaryPath -PathType Leaf) {
            Remove-Item -LiteralPath $temporaryPath -Force
        }
    }
}

function Assert-SiblingWorkPath([string]$Path, [string]$Kind) {
    $targetParent = Split-Path -Path $target -Parent
    $candidateParent = Split-Path -Path $Path -Parent
    $targetLeaf = Split-Path -Path $target -Leaf
    $candidateLeaf = Split-Path -Path $Path -Leaf
    if (!(Test-SamePath $candidateParent $targetParent) -or
        !$candidateLeaf.StartsWith("$targetLeaf.__$Kind-", $comparison)) {
        throw "Refusing recursive cleanup outside validated sibling staging: $Path"
    }
}

function Remove-WorkDirectory([string]$Path, [string]$Kind) {
    Assert-SiblingWorkPath $Path $Kind
    if (Test-Path -LiteralPath $Path -PathType Container) {
        Remove-Item -LiteralPath $Path -Recurse -Force
    }
}

function Read-Record([string]$Root) {
    $path = Join-Path $Root $recordName
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    try { return Get-Content -LiteralPath $path -Raw | ConvertFrom-Json }
    catch { throw "Malformed install record: $path" }
}

function Test-VerifiedLegacyInstall([string]$Root) {
    $pluginPath = Join-Path $Root 'plugin.json'
    $mcpPath = Join-Path $Root 'mcp_config.json'
    $skill = Join-Path $Root 'skills/codex-subagent/SKILL.md'
    $watch = Join-Path $Root 'scripts/subagent-watch.mjs'
    $reporter = Join-Path $Root 'scripts/codex-hook-reporter.mjs'
    if (!(Test-Path -LiteralPath $pluginPath -PathType Leaf) -or
        !(Test-Path -LiteralPath $mcpPath -PathType Leaf) -or
        !(Test-Path -LiteralPath $skill -PathType Leaf) -or
        !(Test-Path -LiteralPath $watch -PathType Leaf) -or
        !(Test-Path -LiteralPath $reporter -PathType Leaf)) {
        return $false
    }
    try {
        $plugin = Get-Content -LiteralPath $pluginPath -Raw | ConvertFrom-Json
        $mcp = Get-Content -LiteralPath $mcpPath -Raw | ConvertFrom-Json
        $entry = [string]@($mcp.mcpServers.csub.args)[0]
        $configuredWatch = [string]$mcp.mcpServers.csub.env.CODEX_SUBAGENT_WATCH_SCRIPT
        return $plugin.name -ceq 'codex-subagent' -and
            ([IO.Path]::GetFileName($entry) -ieq 'subagent-mcp.mjs') -and
            (Test-SamePath $configuredWatch $watch)
    }
    catch {
        return $false
    }
}

function Get-ManagedState($Record) {
    if ($null -ne $Record) {
        return @{
            Files = @($Record.managedFiles | ForEach-Object { Convert-ToForwardSlash ([string]$_) })
            Directories = @($Record.managedDirectories | ForEach-Object { Convert-ToForwardSlash ([string]$_) })
            Verified = $true
        }
    }
    $verified = Test-VerifiedLegacyInstall $target
    if (!$verified) {
        return @{ Files = @(); Directories = @(); Verified = $false }
    }
    return @{
        Files = @(
            'plugin.json', 'mcp_config.json', 'skills/codex-subagent/SKILL.md',
            'scripts/subagent-watch.mjs', 'scripts/codex-hook-reporter.mjs'
        )
        Directories = @()
        Verified = $true
    }
}

function Test-ManagedRelativePath([string]$RelativePath, $State) {
    foreach ($file in $State.Files) {
        if ([string]::Equals($RelativePath, $file, $comparison)) {
            return $true
        }
    }
    foreach ($directory in $State.Directories) {
        if ([string]::Equals($RelativePath, $directory, $comparison) -or
            $RelativePath.StartsWith($directory + '/', $comparison)) {
            return $true
        }
    }
    return $false
}

function Copy-UnrelatedContent([string]$From, [string]$To, $State) {
    $conflicts = [Collections.Generic.List[string]]::new()
    $copied = 0
    foreach ($file in Get-ChildItem -LiteralPath $From -File -Recurse -Force) {
        $relative = Convert-ToForwardSlash ([IO.Path]::GetRelativePath($From, $file.FullName))
        if ([string]::Equals($relative, $recordName, $comparison) -or
            (Test-ManagedRelativePath $relative $State)) {
            continue
        }
        $destination = Join-Path $To $relative
        if (Test-Path -LiteralPath $destination) {
            $conflicts.Add($relative)
            continue
        }
        $null = New-Item -ItemType Directory -Path (Split-Path -Path $destination -Parent) -Force
        Copy-Item -LiteralPath $file.FullName -Destination $destination -Force
        $copied += 1
    }
    foreach ($directory in Get-ChildItem -LiteralPath $From -Directory -Recurse -Force) {
        $relative = Convert-ToForwardSlash ([IO.Path]::GetRelativePath($From, $directory.FullName))
        if (!(Test-ManagedRelativePath $relative $State)) {
            $null = New-Item -ItemType Directory -Path (Join-Path $To $relative) -Force
        }
    }
    if ($conflicts.Count -gt 0) {
        throw "Unrelated target files conflict with packaged files: $($conflicts -join ', ')"
    }
    return $copied
}

function Remove-EmptyPackageDirectories([string]$Root) {
    foreach ($relative in @('skills/codex-subagent', 'skills', 'scripts')) {
        $path = Join-Path $Root $relative
        if ((Test-Path -LiteralPath $path -PathType Container) -and
            @(Get-ChildItem -LiteralPath $path -Force).Count -eq 0) {
            Remove-Item -LiteralPath $path -Force
        }
    }
}

function Replace-Directory([string]$Stage, [string]$Backup) {
    Assert-SiblingWorkPath $Stage 'stage'
    Assert-SiblingWorkPath $Backup 'backup'
    if (Test-Path -LiteralPath $target -PathType Container) {
        Move-Item -LiteralPath $target -Destination $Backup
    }
    try {
        Move-Item -LiteralPath $Stage -Destination $target
    }
    catch {
        if ((Test-Path -LiteralPath $Backup -PathType Container) -and
            !(Test-Path -LiteralPath $target)) {
            Move-Item -LiteralPath $Backup -Destination $target
        }
        throw
    }
    if (Test-Path -LiteralPath $Backup -PathType Container) {
        try {
            Remove-WorkDirectory $Backup 'backup'
        }
        catch {
            Write-Warning "Installed successfully; backup remains at $Backup because cleanup failed: $($_.Exception.Message)"
        }
    }
}

function Remove-InstalledDirectory([string]$Backup) {
    Assert-SiblingWorkPath $Backup 'backup'
    Move-Item -LiteralPath $target -Destination $Backup
    try {
        Remove-WorkDirectory $Backup 'backup'
    }
    catch {
        if (!(Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $Backup -PathType Container)) {
            Move-Item -LiteralPath $Backup -Destination $target
        }
        throw
    }
}

$leaf = Split-Path -Path $target -Leaf
if ($leaf -cne 'codex-subagent') {
    throw "Refusing target '$target': leaf directory must be 'codex-subagent'."
}

if ($Uninstall) {
    $existed = Test-Path -LiteralPath $target -PathType Container
    if (!$existed) {
        [ordered]@{ uninstalled = $true; existed = $false; targetDir = $target; targetRemoved = $false } | ConvertTo-Json -Compress
        exit 0
    }
    $record = Read-Record $target
    $state = Get-ManagedState $record
    if (!$state.Verified) {
        throw "Refusing to uninstall unmarked directory '$target' without a verified legacy codex-subagent signature."
    }

    $suffix = [Guid]::NewGuid().ToString('N')
    $stage = Join-Path (Split-Path -Path $target -Parent) "$leaf.__stage-$suffix"
    $backup = Join-Path (Split-Path -Path $target -Parent) "$leaf.__backup-$suffix"
    try {
        $null = New-Item -ItemType Directory -Path $stage -Force
        $preserved = Copy-UnrelatedContent $target $stage $state
        Remove-EmptyPackageDirectories $stage
        $hasPreservedContent = @(Get-ChildItem -LiteralPath $stage -Force).Count -gt 0
        if ($hasPreservedContent) {
            Replace-Directory $stage $backup
        }
        else {
            Remove-InstalledDirectory $backup
        }
        [ordered]@{
            uninstalled = $true
            existed = $true
            targetDir = $target
            preservedUnrelatedFiles = $preserved
            targetRemoved = !(Test-Path -LiteralPath $target)
        } | ConvertTo-Json -Compress
    }
    finally {
        if (Test-Path -LiteralPath $stage -PathType Container) {
            Remove-WorkDirectory $stage 'stage'
        }
    }
    exit 0
}

if (Test-SamePath $target $packageRoot) {
    throw "Refusing to install the package over itself: $target"
}
if (Test-PathWithin $target $packageRoot) {
    throw "Refusing target inside package source: $target"
}

$lock = Get-Content -LiteralPath (Join-Path $packageRoot 'package-lock.json') -Raw | ConvertFrom-Json -AsHashtable
if (!$lock.ContainsKey('lockfileVersion')) {
    throw 'package-lock.json is missing lockfileVersion.'
}
$npm = Get-Command -Name 'npm.cmd' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $npm) {
    $npm = Get-Command -Name 'npm' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
}
if ($null -eq $npm) {
    throw 'npm is required to install codex-subagent from its lockfile.'
}

$suffix = [Guid]::NewGuid().ToString('N')
$targetParent = Split-Path -Path $target -Parent
$stage = Join-Path $targetParent "$leaf.__stage-$suffix"
$backup = Join-Path $targetParent "$leaf.__backup-$suffix"
$targetExisted = Test-Path -LiteralPath $target -PathType Container
try {
    $null = New-Item -ItemType Directory -Path $targetParent -Force
    $null = New-Item -ItemType Directory -Path $stage -Force
    $packageSources = @(
        '.npmrc', 'package.json', 'package-lock.json', 'LICENSE', 'VERSION', 'plugin.json',
        'skills/codex-subagent/SKILL.md',
        'scripts/atomic-json.mjs', 'scripts/codex-create-thread.mjs',
        'scripts/codex-fork-context.mjs', 'scripts/codex-hook-reporter.mjs',
        'scripts/codex-new-session.mjs', 'scripts/install-codex-hooks.mjs',
        'scripts/install-subagent-plugin.ps1', 'scripts/native-sessions-index.mjs',
        'scripts/project-identity.mjs',
        'scripts/subagent-codex-adapter.mjs', 'scripts/subagent-engine.mjs',
        'scripts/subagent-mcp.mjs', 'scripts/subagent-reconciler.mjs',
        'scripts/subagent-store.mjs', 'scripts/subagent-watch.mjs'
    )
    foreach ($relative in $packageSources) {
        $sourcePath = Join-Path $packageRoot $relative
        if (!(Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
            throw "Required packaged source missing: $relative"
        }
        $destinationPath = Join-Path $stage $relative
        $null = New-Item -ItemType Directory -Path (Split-Path -Path $destinationPath -Parent) -Force
        Copy-Item -LiteralPath $sourcePath -Destination $destinationPath -Force
    }

    Push-Location -LiteralPath $stage
    try {
        $npmOutput = @(& $npm.Source ci --omit=dev --no-audit --no-fund --ignore-scripts 2>&1)
        $npmExitCode = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
    if ($npmExitCode -ne 0) {
        throw "npm ci failed with exit code $npmExitCode`n$((($npmOutput | ForEach-Object { [string]$_ }) -join [Environment]::NewLine))"
    }

    $mcpPath = Join-Path $target 'scripts/subagent-mcp.mjs'
    $watchPath = Join-Path $target 'scripts/subagent-watch.mjs'
    $mcpConfig = [ordered]@{
        mcpServers = [ordered]@{
            csub = [ordered]@{
                command = 'node'
                args = @(Convert-ToForwardSlash $mcpPath)
                env = [ordered]@{ CODEX_SUBAGENT_WATCH_SCRIPT = (Convert-ToForwardSlash $watchPath) }
            }
        }
    }
    Write-Utf8Atomic (Join-Path $stage 'mcp_config.json') (($mcpConfig | ConvertTo-Json -Depth 6) + "`n")

    $managedFiles = @(
        Get-ChildItem -LiteralPath $stage -File -Recurse -Force |
            ForEach-Object { Convert-ToForwardSlash ([IO.Path]::GetRelativePath($stage, $_.FullName)) } |
            Where-Object { !$_.StartsWith('node_modules/', $comparison) }
    )
    $targetRecord = if ($targetExisted) { Read-Record $target } else { $null }
    $targetState = Get-ManagedState $targetRecord
    $preserved = 0
    if ($targetExisted) {
        $preserved = Copy-UnrelatedContent $target $stage $targetState
    }

    $version = (Get-Content -LiteralPath (Join-Path $packageRoot 'VERSION') -Raw).Trim()
    $record = [ordered]@{
        schemaVersion = 1
        packageName = 'codex-subagent'
        packageVersion = $version
        managedFiles = @($managedFiles + $recordName | Sort-Object -Unique)
        managedDirectories = @('node_modules')
        installedAt = [DateTimeOffset]::UtcNow.ToString('o')
    }
    Write-Utf8Atomic (Join-Path $stage $recordName) (($record | ConvertTo-Json -Depth 5) + "`n")

    Replace-Directory $stage $backup
    [ordered]@{
        installed = $true
        upgraded = $targetExisted
        targetDir = $target
        version = $version
        usedLockfile = $true
        dependenciesInstalled = (Test-Path -LiteralPath (Join-Path $target 'node_modules') -PathType Container)
        mcpEntry = (Convert-ToForwardSlash $mcpPath)
        watchScript = (Convert-ToForwardSlash $watchPath)
        hookReporter = (Convert-ToForwardSlash (Join-Path $target 'scripts/codex-hook-reporter.mjs'))
        preservedUnrelatedFiles = $preserved
    } | ConvertTo-Json -Compress
}
finally {
    if (Test-Path -LiteralPath $stage -PathType Container) {
        Remove-WorkDirectory $stage 'stage'
    }
}
