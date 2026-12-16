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
                $params.Body = ConvertTo-Json -InputObject $body -Depth 7 -Compress
                $params.ContentType = 'application/json'
            }
            return Invoke-RestMethod @params
        } catch {
            if ($attempt -eq 2) { throw }
            Start-Sleep -Seconds 10
        }
    }
}

function New-HardwareRecord($name, $slot, $model, $serial, $detail, $family) {
    $record = @{name=$name; slot=$slot; model=$model; serial=$serial; detail=$detail; family=$family}
    foreach ($key in @($record.Keys)) {
        $text = ([string]$record[$key] -replace '\s+', ' ').Trim()
        $record[$key] = $text.Substring(0, [Math]::Min(160, $text.Length))
    }
    return $record
}

function Read-MonitorText($characters) {
    return -join @($characters | Where-Object { $_ -gt 0 } | ForEach-Object { [char]$_ })
}

function Get-HardwareSnapshot {
    $snapshot = @{}
    try {
        $snapshot.cpu = @(Get-CimInstance Win32_Processor | ForEach-Object {
            New-HardwareRecord $_.Name $_.DeviceID $_.Name $_.SerialNumber $_.SocketDesignation ''
        })
    } catch { Write-Warning 'Windows could not enumerate processors.' }
    try {
        $snapshot.ram = @(Get-CimInstance Win32_PhysicalMemory | ForEach-Object {
            $slot = if ($_.DeviceLocator) { "$($_.BankLabel):$($_.DeviceLocator)" } else { $_.Tag }
            $size = '{0:g} GB' -f ($_.Capacity / 1GB)
            $speed = if ($_.ConfiguredClockSpeed) { "$size, $($_.ConfiguredClockSpeed) MT/s" } else { $size }
            New-HardwareRecord "$($_.Manufacturer) $size" $slot $_.PartNumber $_.SerialNumber $speed $_.PartNumber
        })
    } catch { Write-Warning 'Windows could not enumerate memory modules.' }
    try {
        $cards = @(Get-CimInstance Win32_VideoController | Where-Object { $_.PNPDeviceID -like 'PCI\*' })
        $uuids = @()
        $nvidiaTool = Get-Command nvidia-smi -ErrorAction SilentlyContinue
        if ($nvidiaTool) {
            try { $uuids = @(& $nvidiaTool --query-gpu=uuid --format=csv,noheader 2>$null | Where-Object { $_ -match '^GPU-' }) }
            catch { $uuids = @() }
        }
        $singleNvidia = @($cards | Where-Object { $_.PNPDeviceID -like 'PCI\VEN_10DE*' }).Count -eq 1
        $snapshot.gpu = @($cards | ForEach-Object {
            $serial = if ($singleNvidia -and $uuids.Count -eq 1 -and $_.PNPDeviceID -like 'PCI\VEN_10DE*') { $uuids[0] } else { '' }
            New-HardwareRecord $_.Name $_.PNPDeviceID $_.Name $serial '' ''
        })
    } catch { Write-Warning 'Windows could not enumerate graphics cards.' }
    try {
        $snapshot.monitor = @(Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorID | Where-Object Active | ForEach-Object {
            $vendor = (Read-MonitorText $_.ManufacturerName).Trim()
            $product = (Read-MonitorText $_.ProductCodeID).Trim().PadLeft(4, '0')
            $name = (Read-MonitorText $_.UserFriendlyName).Trim()
            if (-not $name) { $name = "$vendor $product" }
            New-HardwareRecord $name $_.InstanceName "$vendor $product" (Read-MonitorText $_.SerialNumberID) '' "$vendor$product"
        })
    } catch { Write-Warning 'Windows could not enumerate monitors.' }
    return $snapshot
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
            try {
                $counter = Get-StorageReliabilityCounter -Disk $disk -ErrorAction Stop
                if ($null -ne $counter.PowerOnHours) {
                    $reading.power_on_hours = [long]$counter.PowerOnHours
                }
            } catch {
                # Some drivers and USB bridges do not expose SMART counters to this account.
            }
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
    $hardware = Get-HardwareSnapshot
    $result = Send-StorageRequest 'POST' @{drives = $drives; hardware = $hardware}
    Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last-run.txt') -Value "$($result.checked_at) accepted $($result.accepted) drive readings"
} catch {
    Set-Content -LiteralPath (Join-Path $PSScriptRoot 'last-run.txt') -Value "$(Get-Date -Format o) report failed: $($_.Exception.Message)"
    throw
}
