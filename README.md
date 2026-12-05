# Store Dash

Store Dash is a self-hosted dashboard for storage inventory, Proxmox guest backups, service reachability, and a to-do list with subtasks. It uses Python's standard library, SQLite, and plain HTML, CSS, and JavaScript.

| Page | What it shows |
| --- | --- |
| Storage Monitor | Devices, drives, health, measured usage, and an unassigned hardware tray |
| Backup | External HDD status, guest backup progress, and errors by guest |
| Service Health | Ping and HTTPS reachability for configured hostnames |
| To-do | Editable tasks and subtasks |
| Instructor | Named session lists with checkable tasks and multiline instructions |

## Run locally

Run `python server.py` from the repository root and open `http://127.0.0.1:8185`. The app creates an empty SQLite database on first start. The local server has no login, so keep its listener on loopback. The production reverse proxy handles browser authentication.

## Install

- [Dashboard, reverse proxy, and Proxmox setup](docs/deployment.md)
- [Windows reporter that runs once at sign-in](docs/windows-reporter.md)
- [Back up and restore private Dashboard state](docs/state.md)
- [Read Instructor lists from a session](docs/instructor.md)

The repository includes the live application, static assets, both reporters, the backup bridge, and deployment files with example settings. Configure your own addresses and credentials before installing. The Dashboard database, deployed site settings, and reporter credentials are private operational data.
