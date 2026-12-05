[CmdletBinding()]
param(
  [switch]$Apply,
  [string]$ExpectedBranch = 'exp/rrf-evaluation',
  [string]$ExpectedHead = '2d77ebb431201686ea36e5fba3e411178d8176af'
)

$ErrorActionPreference = 'Stop'

function Invoke-Git([string[]]$Arguments) {
  $output = & git @Arguments 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "git $($Arguments -join ' ') failed with exit code $LASTEXITCODE`n$($output -join "`n")"
  }
  return @($output)
}

function Normalize-RepoPath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { throw 'Manifest contains an empty path' }
  if ([IO.Path]::IsPathRooted($Path)) { throw "Manifest contains an absolute path: $Path" }
  if ($Path.Contains('\')) { throw "Manifest path must use '/': $Path" }
  if ($Path -match '(^|/)\.\.?(/|$)') { throw "Manifest contains traversal: $Path" }
  if ($Path.StartsWith('.git/', [StringComparison]::OrdinalIgnoreCase) -or $Path -eq '.git') {
    throw "Manifest cannot publish Git metadata: $Path"
  }
  return $Path
}

$repoRoot = (Invoke-Git @('rev-parse', '--show-toplevel') | Select-Object -First 1).ToString().Trim()
$repoRoot = [IO.Path]::GetFullPath($repoRoot)
$gitDirRaw = (Invoke-Git @('rev-parse', '--git-dir') | Select-Object -First 1).ToString().Trim()
$gitDir = if ([IO.Path]::IsPathRooted($gitDirRaw)) { [IO.Path]::GetFullPath($gitDirRaw) } else { [IO.Path]::GetFullPath((Join-Path $repoRoot $gitDirRaw)) }
$manifestDir = Join-Path $gitDir 'bbdb-publication'
$manifestPath = Join-Path $manifestDir 'manifest.json'

if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
  throw "Publication manifest is missing: $manifestPath"
}

$branch = (Invoke-Git @('branch', '--show-current') | Select-Object -First 1).ToString().Trim()
$head = (Invoke-Git @('rev-parse', 'HEAD') | Select-Object -First 1).ToString().Trim()
if ($branch -ne $ExpectedBranch) { throw "Unexpected branch '$branch'; expected '$ExpectedBranch'" }
if ($head -ne $ExpectedHead) { throw "Unexpected HEAD '$head'; expected '$ExpectedHead'" }

$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$include = @($manifest.include | ForEach-Object { Normalize-RepoPath ([string]$_) })
$exclude = @($manifest.exclude | ForEach-Object { Normalize-RepoPath ([string]$_) })
$review = @($manifest.review | ForEach-Object { Normalize-RepoPath ([string]$_) })

$allEntries = @($include + $exclude + $review)
$duplicates = @($allEntries | Group-Object | Where-Object Count -gt 1)
if ($duplicates.Count -gt 0) { throw "Manifest contains duplicate or overlapping paths: $($duplicates.Name -join ', ')" }

$tracked = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($path in (Invoke-Git @('ls-files'))) { [void]$tracked.Add($path.Trim().Replace('\','/')) }

function Get-AbsoluteRepoPath([string]$RelativePath) {
  $candidate = [IO.Path]::GetFullPath((Join-Path $repoRoot ($RelativePath -replace '/', [IO.Path]::DirectorySeparatorChar)))
  $rootWithSeparator = $repoRoot.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
  if (-not $candidate.StartsWith($rootWithSeparator, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Manifest path escapes repository: $RelativePath"
  }
  return $candidate
}

function Test-ManifestPath([string]$RelativePath, [bool]$MustExist) {
  $absolute = Get-AbsoluteRepoPath $RelativePath
  if ($MustExist -and -not (Test-Path -LiteralPath $absolute -PathType Leaf)) {
    throw "Manifest include is missing: $RelativePath"
  }
  if (-not $MustExist -and -not (Test-Path -LiteralPath $absolute -PathType Leaf)) {
    Write-Warning "Manifest review/exclude path is absent: $RelativePath"
    return $false
  }
  if ($MustExist -and -not $tracked.Contains($RelativePath)) {
    $ignored = & git check-ignore --no-index --quiet -- $RelativePath 2>$null
    if ($LASTEXITCODE -eq 0) {
      throw "Manifest path is ignored and cannot be included: $RelativePath"
    }
  }
  return $true
}

foreach ($path in $include) { [void](Test-ManifestPath $path $true) }
foreach ($path in $exclude) { [void](Test-ManifestPath $path $false) }
foreach ($path in $review) { [void](Test-ManifestPath $path $false) }

$includeBytes = [int64]0
$includeRows = foreach ($path in $include) {
  $file = Get-Item -LiteralPath (Get-AbsoluteRepoPath $path)
  $includeBytes += [int64]$file.Length
  [pscustomobject]@{ Path = $path; Bytes = [int64]$file.Length }
}

$indexPath = Join-Path $gitDir 'index'
$indexHashBefore = if (Test-Path -LiteralPath $indexPath) { (Get-FileHash -Algorithm SHA256 -LiteralPath $indexPath).Hash } else { '<missing>' }
$status = Invoke-Git @('status', '--porcelain=v1')
$staged = @($status | Where-Object { $_ -match '^[AMDRCU][AMDRCU ]' })
if ($Apply -and $staged.Count -gt 0) { throw "Refusing -Apply with pre-existing staged changes ($($staged.Count))" }

Write-Output "BBDB publication staging preview"
Write-Output "Repository: $repoRoot"
Write-Output "Branch: $branch"
Write-Output "HEAD: $head"
Write-Output "Mode: $(if($Apply){'APPLY'}else{'PREVIEW'})"
Write-Output "INCLUDE: $($include.Count) files / $includeBytes bytes"
Write-Output "EXCLUDE: $($exclude.Count) paths"
Write-Output "REVIEW: $($review.Count) paths"
Write-Output ""
Write-Output "Included files:"
$includeRows | Format-Table -AutoSize

if ($Apply) {
  $includeFile = Join-Path $manifestDir 'include.txt'
  if (-not (Test-Path -LiteralPath $includeFile -PathType Leaf)) { throw "include.txt is missing: $includeFile" }
  & git add --pathspec-from-file=$includeFile
  if ($LASTEXITCODE -ne 0) { throw "git add --pathspec-from-file failed with exit code $LASTEXITCODE" }
  $indexHashAfter = if (Test-Path -LiteralPath $indexPath) { (Get-FileHash -Algorithm SHA256 -LiteralPath $indexPath).Hash } else { '<missing>' }
  if ($indexHashBefore -eq $indexHashAfter) { throw 'Apply completed without changing the index' }
  $stagedAfter = @(Invoke-Git @('diff', '--cached', '--name-only')) | ForEach-Object { $_.Trim().Replace('\','/') }
  $unexpected = @($stagedAfter | Where-Object { $_ -notin $include })
  if ($unexpected.Count -gt 0) { throw "Staged paths outside INCLUDE: $($unexpected -join ', ')" }
  Write-Output "Applied $($stagedAfter.Count) paths. Index SHA256: $indexHashAfter"
} else {
  $indexHashAfter = if (Test-Path -LiteralPath $indexPath) { (Get-FileHash -Algorithm SHA256 -LiteralPath $indexPath).Hash } else { '<missing>' }
  if ($indexHashBefore -ne $indexHashAfter) { throw 'Preview changed the Git index' }
  Write-Output "Preview complete. Git index unchanged: $indexHashBefore"
}
