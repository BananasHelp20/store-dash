# Deploy Store Dash

The production layout uses a Debian container for Store Dash and Nginx, a Proxmox host for backups and Linux drive measurements, and an optional Cloudflare Tunnel for HTTPS. The examples use `dash.example.com` and container 500. Replace the sample names, IDs, addresses, and UUIDs with your own.

## 1. Install the application in the Dashboard container

1. Install Debian packages with `apt install python3 nginx apache2-utils openssh-client iputils-ping git curl`.
2. Clone this repository, then run these commands as root from its root directory.

   ```sh
   install -d -m 0755 /opt/willi-dashboard /etc/store-dash
   install -m 0644 server.py operations.py storage_reports.py hardware.py /opt/willi-dashboard/
   cp -a public /opt/willi-dashboard/
   install -m 0644 deploy/willi-dashboard.service /etc/systemd/system/
   install -m 0644 deploy/dashboard.env.example /etc/store-dash/dashboard.env
   install -m 0644 deploy/health.example.json /etc/store-dash/health.json
   ```

3. Edit `/etc/store-dash/dashboard.env`. Set `DASHBOARD_ORIGIN` to the canonical HTTPS origin without a trailing slash. Set `DASHBOARD_BACKUP_HOST` to the Proxmox management address. Optionally add a comma-separated list of drive serials known to contain APFS partitions under `STORE_DASH_APFS_SERIALS`.
4. Edit `/etc/store-dash/health.json`. Set each hostname to its `[guest ID, guest name]` pair. List the DNS suffixes from which the bridge may discover services. Use an empty object for `hosts` and an empty array for `discovery_domains` to disable those checks.
5. Run `systemctl daemon-reload` and `systemctl enable --now willi-dashboard.service`. Check `systemctl status willi-dashboard.service` and `curl --fail http://127.0.0.1:8185/api/inventory`. Add devices and drives through Storage Monitor, or restore a private database following [State and credentials](state.md).

## 2. Authenticate the website and publish HTTPS

1. Copy `deploy/nginx.conf` to `/etc/nginx/sites-available/willi-dashboard`. Replace `dash.example.com` with the public hostname. Replace both references to the example connector IP, including the escaped address in the protocol check, with the LAN address of the trusted HTTPS connector. The example accepts loopback and that connector only.
2. Run `htpasswd -c /etc/nginx/willi-dashboard-admins admin` for the first browser login. Use `htpasswd` without `-c` for later users. Give the Nginx service group read access with `chown root:www-data /etc/nginx/willi-dashboard-admins` and `chmod 0640 /etc/nginx/willi-dashboard-admins`.
3. Symlink the site into `/etc/nginx/sites-enabled/`, run `nginx -t`, and reload Nginx. If this container is dedicated to Store Dash, remove the default site's symlink if enabled.
4. In the existing Cloudflare Tunnel, publish the hostname to `http://DASHBOARD_CONTAINER_IP:80`. The connector must supply the original HTTPS scheme. Keep the Python listener private.
5. Open the public HTTPS address and confirm that the browser requests a password. `/api/storage-report` uses its own device tokens and returns HTTP 401 without one. Keep the separate Nginx location for that path.

## 3. Connect the Proxmox backup bridge

1. Mount the backup filesystem by UUID at a dedicated host path. Verify `findmnt --mountpoint /mnt/europa-hdd-backups` and record its filesystem UUID with `lsblk -o NAME,UUID,FSTYPE,MOUNTPOINTS`. These steps use an existing backup filesystem.
2. Add a directory storage in Proxmox with backup content enabled. The storage ID and path must match `storage_id` and `backup_destination` in the bridge config. Verify the storage appears as active in `pvesm status`.
3. On the host, from the repository root, run the following. Edit the new JSON before exposing the SSH bridge. Set its exact filesystem UUID, Dashboard container ID, hosts, tunnel container IDs, and guest exclusion list. The example excludes VM 600.

   ```sh
   install -d -m 0700 /etc/store-dash
   install -m 0600 deploy/europa/bridge.example.json /etc/store-dash/bridge.json
   install -m 0755 deploy/europa/europa-dashboard-backup /usr/local/sbin/
   install -m 0644 deploy/europa/willi-dashboard-backup.service /etc/systemd/system/
   install -D -m 0644 deploy/europa/10-refresh-storage.conf \
     /etc/systemd/system/willi-dashboard-backup.service.d/10-refresh-storage.conf
   systemctl daemon-reload
   ```

4. In the Dashboard container, generate a dedicated key with `install -d -m 0700 /etc/willi-dashboard` and `ssh-keygen -q -t ed25519 -N '' -f /etc/willi-dashboard/europa_backup_key`. Save the Proxmox host's independently verified SSH host key as `/etc/willi-dashboard/europa_known_hosts`, with the same hostname or IP used for `DASHBOARD_BACKUP_HOST`.
5. On the Proxmox host, append the **public** key to root's authorized keys using this restriction. Replace the example source IP with the Dashboard container's IP and append the real key on the same line.

   ```text
   from="192.0.2.30",restrict,command="/usr/local/sbin/europa-dashboard-backup" ssh-ed25519 PUBLIC_KEY Store-Dash
   ```

6. In the container, install the credential drop-in with `install -D -m 0644 deploy/backup-credentials.conf /etc/systemd/system/willi-dashboard.service.d/10-backup-credentials.conf`. Run `systemctl daemon-reload` and restart `willi-dashboard.service`. Check `/api/backup` through loopback or the Backup page. The bridge checks the mounted filesystem UUID before accepting a backup. A backup uses snapshot mode and writes guest archives to the configured external HDD. External bind mounts such as Nextcloud's data and Jellyfin's media require their own backup.

## 4. Install Europa's storage reporter

1. Add Europa as a device in Storage Monitor. Find its ID in `/api/inventory`. On the Dashboard container, run `python3 deploy/provision-reporter.py /var/lib/willi-dashboard/inventory.sqlite3 DEVICE_ID --discover-drives`. Copy the printed token directly into the protected reporter config. Only the Proxmox reporter needs discovery privileges.
2. On the host, install `python3 lvm2 smartmontools ntfs-3g e2fsprogs exfatprogs dmidecode pciutils`. Proxmox supplies `lxc-info`, `lsblk`, and `nsenter`. The reporter reads allocation counters on unmounted ext, NTFS, and exFAT partitions using their filesystem tools. It scans processors and memory through SMBIOS, graphics through PCI, and monitors through Linux DRM and EDID.
3. Install the script, timer, and hotplug files from the repository.

   ```sh
   install -D -m 0755 deploy/europa/storage-report.py /usr/local/lib/willi-storage-reporter/storage-report.py
   install -d -m 0700 /etc/willi-storage-reporter
   install -m 0600 deploy/europa/storage-reporter.example.json /etc/willi-storage-reporter/config.json
   install -m 0644 deploy/europa/willi-storage-report.service deploy/europa/willi-storage-report.timer /etc/systemd/system/
   install -m 0644 deploy/europa/willi-storage-hotplug.path deploy/europa/willi-storage-hotplug.service /etc/systemd/system/
   install -m 0644 deploy/europa/99-willi-storage-hotplug.rules /etc/udev/rules.d/
   ```

4. Edit the reporter config with the token and Dashboard container ID. The loopback URL is reached inside the container's network namespace. The token must correspond to Europa's Dashboard device. If the Dashboard container ID changes, update the reporter config and restart the reporter to confirm it can still submit a scan.
5. Run `systemctl daemon-reload`, `udevadm control --reload-rules`, and `systemctl enable --now willi-storage-report.timer willi-storage-hotplug.path`. Run `systemctl start willi-storage-report.service` for the first scan. Inspect `journalctl -u willi-storage-report.service -n 25`. Scans run at boot, every 15 minutes, on device changes, and after the Dashboard backup service exits.

### Register a Raspberry Pi

1. Add the Pi as its own device in Storage Monitor. Provision its token with `python3 deploy/provision-reporter.py /var/lib/willi-dashboard/inventory.sqlite3 DEVICE_ID --discover-local`. This lets the Pi discover its own attached storage and register it under its device.
2. On the Pi, use the same reporter script, service and timer as Europa. Install Python 3 and util-linux. Optional tools such as `smartmontools`, `ntfs-3g`, `exfatprogs`, `dmidecode`, and `pciutils` extend reporting where the Pi supports them. Skip the Proxmox and hotplug steps.
3. Use `deploy/europa/raspberry-pi.example.json` for the protected reporter configuration. Enter the Dashboard's HTTPS URL and the Pi's device token. Set `storage_os` to the label you want for its SD cards. This configuration connects directly over HTTPS.
4. Enable `willi-storage-report.timer` and start `willi-storage-report.service` for the first scan. Check the service journal and the Pi's Storage Monitor entry. The reporter records SD card capacity and filesystem use, available onboard memory, CPU, integrated graphics on supported Pi models, and any displays reported by Linux DRM.

## 5. Verify the installation

Open Storage Monitor and confirm the drive readings. Open Backup and check the target and guest list before starting a real backup. Confirm that Service Health has the expected hosts and that To-do changes persist after a reload. Install each Windows reporter with a separate token and follow the [Windows verification steps](windows-reporter.md).
