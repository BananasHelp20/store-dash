# State and credentials

The Dashboard code and assets live in `/opt/willi-dashboard`. The live SQLite database is `/var/lib/willi-dashboard/inventory.sqlite3`. It holds inventory, drive readings, detected hardware, to-do items, Instructor lists, and hashes of device reporter tokens. Keep it outside the public repository.

## Export the live database

Use SQLite's backup API to get a consistent snapshot while Store Dash is running. Run in the Dashboard container as root, then move the resulting file to private backup storage.

```sh
umask 077
python3 - <<'PY'
import sqlite3
source = sqlite3.connect("file:/var/lib/willi-dashboard/inventory.sqlite3?mode=ro", uri=True)
with sqlite3.connect("store-dash-backup.sqlite3") as backup:
    source.backup(backup)
    assert backup.execute("PRAGMA integrity_check").fetchone() == ("ok",)
source.close()
PY
```

## Restore the database

1. Bring the new service up once so systemd creates its state directory. Stop it with `systemctl stop willi-dashboard.service`.
2. Save the existing database separately. Copy the verified snapshot over the stopped database while preserving the original file's owner, group, and permissions. If present, archive the stopped instance's old `-wal` and `-shm` files with its old database so they cannot be applied to the restored file.
3. Start the service. Check the Storage Monitor and To-do pages and confirm a reporter can submit readings. Reporter token hashes come with the database, so existing clients still need their original plaintext tokens or a newly provisioned one.

## Back up configuration separately

Store these files in private backups. Restore paths and permissions from [the deployment guide](deployment.md).

| Location | Role |
| --- | --- |
| Dashboard container, `/etc/store-dash/` | Origin, local drive metadata, and health-check hosts |
| Dashboard container, `/etc/nginx/willi-dashboard-admins` | Browser login password hashes |
| Dashboard container, `/etc/willi-dashboard/` | Backup SSH private key and pinned host key |
| Proxmox host, `/etc/store-dash/bridge.json` | Backup filesystem identity, included scope, and tunnel discovery |
| Proxmox host, `/etc/willi-storage-reporter/config.json` | Linux reporter endpoint and token |
| Windows client, `%LOCALAPPDATA%\WilliStorageReporter\config.json` | Windows reporter endpoint, token, and serial aliases |

Never commit these files, the database, or an archive containing them. Keep browser passwords and Cloudflare credentials with your password or secrets manager.
