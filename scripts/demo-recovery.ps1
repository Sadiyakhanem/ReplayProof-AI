#requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

function Convert-EpochUtc([long]$Milliseconds) {
    [DateTimeOffset]::FromUnixTimeMilliseconds($Milliseconds).UtcDateTime.ToString('o')
}

function Write-DemoEvent([string]$Message, [ConsoleColor]$Color = 'Green', [string]$At = '') {
    if (-not $At) { $At = [DateTime]::UtcNow.ToString('o') }
    Write-Host "[$At] $Message" -ForegroundColor $Color
}

$snapshotScript = @'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  db.exec('PRAGMA busy_timeout=5000; BEGIN');
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='batches'").get()) {
    console.log('{"ready":false}');
  } else {
    const complete = db.prepare(`
      SELECT b.id, b.lane, b.digest, count(e.id) AS commits, min(e.at) AS committedAt,
             min(e.id) AS commitEventId, json_extract(e.detail,'$.passed') AS passed,
             json_extract(e.detail,'$.failed') AS failed
      FROM batches b LEFT JOIN events e ON e.stage='result-analysis' AND e.event='checkpoint'
        AND json_extract(e.detail,'$.batch')=b.id
      WHERE b.state='complete' GROUP BY b.id ORDER BY commitEventId
    `).all();
    const pending = db.prepare("SELECT id FROM batches WHERE state='pending' ORDER BY id").all();
    const resumed = db.prepare("SELECT id, at FROM events WHERE stage='requirements-analysis' AND event='resumed' ORDER BY id").all();
    const omega = db.prepare("SELECT at FROM events WHERE event='omega-checkpoint' ORDER BY id LIMIT 1").get() ?? null;
    const keys = db.prepare(`
      SELECT count(*) AS total, count(DISTINCT json_extract(j.value,'$.key')) AS distinctKeys
      FROM batches b, json_each(b.cases) j WHERE b.state='complete'
    `).get();
    console.log(JSON.stringify({ ready: true, complete, pending, resumed, omega, keys }));
  }
} finally {
  db.close();
}
'@

function Read-RecoverySnapshot {
    if (-not (Test-Path -LiteralPath $db -PathType Leaf)) { return $null }
    $json = $snapshotScript | & $node - $db
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the demo checkpoint.' }
    $json | ConvertFrom-Json
}

function Show-RecoverySnapshot($Snapshot, [hashtable]$Display, [switch]$Recovering) {
    if (-not $Snapshot -or -not $Snapshot.ready) { return }
    if (-not $Display.Omega -and $Snapshot.omega) {
        Write-DemoEvent 'Omega workflow started (first persisted Omega checkpoint).' -At (Convert-EpochUtc $Snapshot.omega.at)
        $Display.Omega = $true
    }
    foreach ($resume in $Snapshot.resumed) {
        if ($Display.Resumes.ContainsKey($resume.id)) { continue }
        Write-DemoEvent "Resume confirmed in SQLite (event $($resume.id))." Cyan (Convert-EpochUtc $resume.at)
        $Display.Resumes[$resume.id] = $true
    }
    foreach ($batch in $Snapshot.complete) {
        if ($Display.Batches.ContainsKey($batch.id)) { continue }
        if ($batch.commits -lt 1) { throw "Completed batch $($batch.id) has no SQLite completion event." }
        $Display.Batches[$batch.id] = $true
        $label = if ($Recovering) { 'Recovered run' } else { 'Initial run' }
        $color = if ($Recovering) { 'Cyan' } else { 'Green' }
        Write-DemoEvent ("{0}: {1}/{2} batches complete | SQLite event {3} | batch {4}: {5} | {6} passed, {7} failed" -f
            $label, $Display.Batches.Count, $batchLimit, $batch.commitEventId, $batch.id, $batch.lane, $batch.passed, $batch.failed) `
            $color (Convert-EpochUtc $batch.committedAt)
    }
}

Push-Location -LiteralPath (Join-Path $PSScriptRoot '..')
try {
    $node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
    if (-not (Test-Path -LiteralPath 'dist\src\m8-adaptive.js' -PathType Leaf)) {
        throw 'Build ReplayProof first with npm.cmd run build.'
    }
    $batchLimit = 24 # Existing --measure limit, not an observed result.
    $run = 'm8-throughput-' + [DateTime]::UtcNow.ToString("yyyyMMdd'T'HHmmssfff'Z'")
    $data = Join-Path 'data' $run
    $evidence = Join-Path 'runs' $run
    $db = Join-Path $data 'adaptive.sqlite'
    if ((Test-Path -LiteralPath $data) -or (Test-Path -LiteralPath $evidence) -or (Test-Path -LiteralPath "$evidence.json")) {
        throw "Run ID already exists: $run"
    }
    $display = @{ Omega = $false; Resumes = @{}; Batches = @{} }
    $workerArgs = @('dist/src/m8-adaptive.js', '--measure', $run)
    $dash = [char]0x2014
    Write-Host "ReplayProof AI $dash Autonomous Recovery Demonstration" -ForegroundColor Cyan
    $first = Start-Process -FilePath $node -ArgumentList $workerArgs -NoNewWindow -PassThru
    Write-DemoEvent "Fresh run $run | worker PID $($first.Id)"
    $deadline = [DateTime]::UtcNow.AddMinutes(5)

    # WaitForExit bounds polling frequency; neither worker waits for the display.
    do {
        if ($first.WaitForExit(250)) { throw 'Worker exited before the interruption could be demonstrated.' }
        $snapshot = Read-RecoverySnapshot
        Show-RecoverySnapshot $snapshot $display
        if ([DateTime]::UtcNow -ge $deadline) { throw "Timed out waiting for four committed batches. Run: $run; worker PID: $($first.Id)" }
    } until ($snapshot -and $snapshot.ready -and @($snapshot.complete).Count -ge 4)

    $killRequestedUtc = [DateTime]::UtcNow.ToString('o')
    Write-DemoEvent "Interrupting this demo's worker tree (PID $($first.Id))." Yellow $killRequestedUtc
    if ($first.HasExited) { throw 'The demo worker exited before taskkill; no interruption was recorded.' }
    $killOutput = & taskkill.exe /PID $first.Id /T /F
    $killExit = $LASTEXITCODE
    if ($killExit -ne 0 -or -not $first.WaitForExit(15000)) { throw "Could not confirm termination of demo worker $($first.Id)." }
    $stoppedUtc = [DateTime]::UtcNow.ToString('o')
    Write-DemoEvent "Interruption confirmed: PID $($first.Id) exited." Yellow $stoppedUtc
    $before = Read-RecoverySnapshot
    Show-RecoverySnapshot $before $display
    if (@($before.complete).Count -lt 4 -or @($before.complete).Count -ge $batchLimit) {
        throw 'The interruption did not leave both completed and unfinished work.'
    }

    $receipts = @(foreach ($batch in $before.complete) {
        $path = Join-Path $data "batches\$($batch.id)\native.json"
        $file = Get-Item -LiteralPath $path
        $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
        if ($hash -ne $batch.digest -or $batch.commits -ne 1) { throw "Pre-restart receipt mismatch for batch $($batch.id)." }
        [pscustomobject]@{ batch = $batch.id; sha256 = $hash; lastWriteUtc = $file.LastWriteTimeUtc.ToString('o'); commitEventId = $batch.commitEventId }
    })
    Write-DemoEvent "$($receipts.Count) committed batches preserved; native receipts verified." Cyan

    New-Item -ItemType Directory -Path $evidence | Out-Null
    $restartRequestedUtc = [DateTime]::UtcNow.ToString('o')
    [ordered]@{
        runId = $run
        interruptedPid = $first.Id
        killRequestedUtc = $killRequestedUtc
        stoppedUtc = $stoppedUtc
        taskkillOutput = @($killOutput)
        restartRequestedUtc = $restartRequestedUtc
        checkpoint = $before
        nativeReceipts = $receipts
    } | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $evidence 'interruption.json') -Encoding utf8

    # Process.Start with UseShellExecute disabled retains the child handle, even for a fast exit.
    # On Windows PowerShell 5.1, Start-Process -PassThru can return a null ExitCode.
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $node
    $startInfo.Arguments = $workerArgs -join ' '
    $startInfo.WorkingDirectory = (Get-Location).ProviderPath
    $startInfo.UseShellExecute = $false
    $second = [System.Diagnostics.Process]::Start($startInfo)
    try {
        Write-DemoEvent "Restarted with the same run ID: $run | worker PID $($second.Id)" Cyan
        while (-not $second.WaitForExit(250)) {
            Show-RecoverySnapshot (Read-RecoverySnapshot) $display -Recovering
        }
        $workerExit = $second.ExitCode
    } finally {
        $second.Dispose()
    }
    $after = Read-RecoverySnapshot
    Show-RecoverySnapshot $after $display -Recovering
    $reportPath = Join-Path $evidence 'morning-report.json'
    $report = if (Test-Path -LiteralPath $reportPath -PathType Leaf) {
        Get-Content -Raw -LiteralPath $reportPath | ConvertFrom-Json
    }
    $termination = if ($report) { $report.termination }
    $replayed = @(foreach ($receipt in $receipts) {
        $batch = $after.complete | Where-Object { $_.id -eq $receipt.batch }
        $path = Join-Path $data "batches\$($receipt.batch)\native.json"
        if (-not $batch -or $batch.commits -ne 1 -or $batch.commitEventId -ne $receipt.commitEventId -or
            $batch.digest -ne $receipt.sha256 -or -not (Test-Path -LiteralPath $path -PathType Leaf) -or
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $receipt.sha256 -or
            (Get-Item -LiteralPath $path).LastWriteTimeUtc.ToString('o') -ne $receipt.lastWriteUtc) {
            $receipt.batch
        }
    })
    $newlyCommitted = @($after.complete | Where-Object { $_.id -notin $receipts.batch })
    $resumeOrderVerified = @($after.resumed).Count -eq 1 -and $newlyCommitted.Count -gt 0 -and
        @($newlyCommitted | Where-Object { $_.commitEventId -le $after.resumed[0].id }).Count -eq 0
    $checks = [ordered]@{
        workerExitedZero = ($null -ne $workerExit -and $workerExit -eq 0)
        measurementComplete = ($termination -eq 'measurement-complete')
        resumePrecedesNewCommits = $resumeOrderVerified
        allBatchesComplete = (@($after.complete).Count -eq $batchLimit)
        noPendingBatches = (@($after.pending).Count -eq 0)
        committedReceiptsUnchanged = ($replayed.Count -eq 0)
        everyCaseKeyDistinct = ($after.keys.total -eq $after.keys.distinctKeys)
        reportMatchesDistinctCases = ($null -ne $report -and $report.uniqueTestsExecuted -eq $after.keys.distinctKeys)
        noModelLaunches = ($null -ne $report -and $report.launches -eq 0)
    }
    $failedChecks = @($checks.Keys | Where-Object { -not $checks[$_] })
    $passed = $failedChecks.Count -eq 0

    [ordered]@{
        runId = $run
        verifiedAtUtc = [DateTime]::UtcNow.ToString('o')
        resumeEventsUtc = @($after.resumed | ForEach-Object { Convert-EpochUtc $_.at })
        resumePrecedesNewCommits = $resumeOrderVerified
        completedBeforeRestart = @($before.complete).Count
        completedAfterRestart = @($after.complete).Count
        newlyCompleted = $newlyCommitted.Count
        changedOrRecommittedBatches = $replayed
        totalCaseKeys = $after.keys.total
        distinctCaseKeys = $after.keys.distinctKeys
        termination = $termination
        workerExitCode = $workerExit
        checks = $checks
        failedChecks = $failedChecks
        passed = $passed
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $evidence 'recovery-verification.json') -Encoding utf8

    if ($replayed.Count -eq 0) {
        Write-DemoEvent "All $($receipts.Count) pre-stop receipts unchanged; none recommitted."
    } else {
        Write-DemoEvent "Changed or recommitted batches: $($replayed -join ', ')." Red
    }
    $verdict = if ($passed) { 'PASS' } else { 'FAIL' }
    $verdictColor = if ($passed) { 'Green' } else { 'Red' }
    Write-Host ''
    Write-DemoEvent ("Recovery verification: {0} | {1} preserved + {2} new = {3}/{4} completed | {5} distinct test cases" -f
        $verdict, $receipts.Count, $newlyCommitted.Count, @($after.complete).Count, $batchLimit, $after.keys.distinctKeys) $verdictColor
    Write-Host "Evidence: $evidence"
    if (-not $passed) { throw "Recovery verification failed ($($failedChecks -join ', ')). Evidence retained in $evidence" }
} finally {
    Pop-Location
}
