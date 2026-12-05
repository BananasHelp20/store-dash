# Report Windows drives once after sign-in

The Windows reporter is a PowerShell script. It reads disk and partition information with `Get-Disk`, `Get-Partition`, and `Get-Volume`. It obtains assigned drive serial numbers from Store Dash and sends one batch of measurements and detected CPUs, RAM modules, graphics cards, and monitors. It runs once at sign-in and exits after its request succeeds or its retries are exhausted. Windows does not need a timer or CrystalDiskInfo for this reporter.

## 1. Register the Windows device in Store Dash

1. Add the PC or laptop and its HDDs and SSDs through Storage Monitor. On Windows, use `Get-Disk | Select-Object Number,FriendlyName,SerialNumber,UniqueId` to match drives to the inventory. Use the actual disk serial for each entry.
2. Find the device ID in the authenticated `/api/inventory` response.
3. On the Dashboard container, generate a token for that ID:

   ```sh
   python3 deploy/provision-reporter.py /var/lib/willi-dashboard/inventory.sqlite3 DEVICE_ID
   ```

   Copy it directly into the Windows configuration. Use a distinct token for each computer. A Windows reporter needs access only to its own device. Use `--replace` to issue a fresh token if one already exists.

## 2. Install for the Windows user who signs in

1. Open PowerShell in the repository directory while signed in as that user.
2. Copy the example to a private location and edit the URL and token.

   ```powershell
   $config = Join-Path $env:LOCALAPPDATA 'store-dash-reporter-config.json'
   Copy-Item .\deploy\windows\config.example.json $config
   notepad $config
   ```

   Leave `aliases` empty unless an enclosure exposes a different identifier. An alias maps an inventory serial to the `UniqueId` returned by `Get-Disk`.
3. Install the reporter:

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\windows\install.ps1 -ConfigPath $config
   ```

   This installs the script and config under `%LOCALAPPDATA%\WilliStorageReporter\` and creates `Store Dash Storage Reporter.lnk` in the current user's Startup folder. The shortcut launches the script in a hidden PowerShell process. Close or remove any previous startup entry running the same script to avoid duplicate reports. Windows runs the shortcut once on each sign-in. If the network is still starting, the reporter retries the affected request up to twice.

## 3. Verify

Trigger one report without signing out, then inspect its result:

```powershell
$reporter = Join-Path $env:LOCALAPPDATA 'WilliStorageReporter'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $reporter 'storage-report.ps1')
Get-Content (Join-Path $reporter 'last-run.txt')
```

Confirm that the report was accepted and the Dashboard shows a fresh **Last checked** time. Then sign out and back in once to verify the startup shortcut. The timestamp should advance once for that sign-in. A disconnected drive retains its previous successful measurement. The reporter records partial usage when it can measure only some of the drive's partitions.

To uninstall, remove the Startup shortcut and uninstall the local reporter directory after saving any settings you need. Remove or replace the matching server token if the old credential should stop working.
