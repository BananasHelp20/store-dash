# Store Dash

Store Dash is a self-hosted dashboard for storage inventory, Proxmox guest backups, service reachability, and a to-do list with subtasks. It uses Python's standard library, SQLite, and plain HTML, CSS, and JavaScript.

| Page | What it shows |
| --- | --- |
| Storage Monitor | Devices, storage by operating system, processors, RAM modules, graphics cards, monitors, and an unassigned hardware tray |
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

Monitors can be registered manually, reordered or moved between devices and the Tray. Their assignment and last detected device are shown separately. CPUs, RAM modules, and graphics cards follow the registered device that detects their stable hardware identifier. When firmware or a driver supplies only a model and a device-local slot, Store Dash tracks the component on that device. A serial-less component cannot be matched reliably across computers.
