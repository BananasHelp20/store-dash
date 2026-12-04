param([string]$ConfigPath = (Join-Path $PSScriptRoot 'config.json'))
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$headers = @{'X-Storage-Token' = $config.token}

function Send-StorageRequest($method, $body) {
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        try {
            $params = @{Uri=$config.endpoint; Headers=$headers; Method=$method; TimeoutSec=20; ErrorAction='Stop'}
            if ($method -eq 'POST') {
                $params.Body = ConvertTo-Json -InputObject $body -Depth 4 -Compress
                $params.ContentType = 'application/json'
            }
            return Invoke-RestMethod @params
        } catch {
            if ($attempt -eq 2) { throw }
            Start-Sleep -Seconds 10
        }
    }
}

try {
    $expected = (Send-StorageRequest 'GET').drives
    $disks = @(Get-Disk)
    if (-not $disks.Count) { throw 'Windows did not enumerate any physical disks.' }
    $drives = @(
        foreach ($entry in $expected) {
            $serial = ([string]$entry.serial).Trim()
            $alias = $config.aliases.PSObject.Properties[$serial]
            $matches = @($disks | Where-Object {
                ([string]$_.SerialNumber).Trim() -ieq $serial -or
                ($alias -and ([string]$_.UniqueId).Trim() -ieq $alias.Value)
            })
            $reading = @{id=$entry.id; serial=$entry.serial; status='missing'}
            if ($matches.Count -ne 1) {
                if ($matches.Count -gt 1) { $reading.status = 'unreadable' }
                $reading
                continue
            }
            $disk = $matches[0]
            $used = 0L
            $readable = 0
            $incomplete = $false
            foreach ($partition in @(Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue)) {
                $volumes = @(Get-Volume -Partition $partition -ErrorAction SilentlyContinue)
                $volume = $volumes | Where-Object { $_.Size -gt 0 -and $_.FileSystem -and $_.FileSystem -ne 'RAW' -and $_.SizeRemaining -le $_.Size } | Select-Object -First 1
                if ($volume) {
                    $used += [long]($volume.Size - $volume.SizeRemaining)
                    $readable++
                } elseif ($partition.Size -ge 512MB) {
                    $incomplete = $true
                }
            }
            $reading.status = 'unreadable'
            if ($readable -and $used -le $disk.Size) {
                $reading.status = if ($incomplete) { 'partial' } else { 'ok' }
                $reading.used_bytes = $used
                $reading.capacity_bytes = [long]$disk.Size
            }
            $reading
        }
    )
    $result = Send-StorageRequest 'POST' @{drives = $drives}
    Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last-run.txt') -Value "$($result.checked_at) accepted $($result.accepted) drive readings"
} catch {
    Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last-run.txt') -Value "$(Get-Date -Format o) report failed: $($_.Exception.Message)"
    throw
}
