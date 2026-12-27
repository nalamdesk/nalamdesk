# NalamDesk 🏥

**NalamDesk** is a private, offline-first clinic desk. Patient records are encrypted on the clinic's own computers, and optional cloud backup is zero knowledge: only the clinic's recovery code opens it.

## Privacy by design

- **Your clinic holds the keys.** NalamDesk cannot open records on your computers or in your cloud backup.
- **Encrypted where you work.** The whole database is encrypted on your own computer or server.
- **Open to inspection.** Every line is public under AGPL-3.0. No independent security review has been done yet.

If you lose the computer and the recovery code, nobody can open the backups, including us. [What NalamDesk can and cannot see](https://nalamdesk.com/security/).

## Architecture
The project is split into two domains:

1.  **Desktop App** (`/desktop`): The core Electron application running locally. Stores data in SQLite.
2.  **[Cloud Platform](./cloud/README.md)** (`/cloud`): The remote infrastructure (API + Web) for syncing and patient access.

## Run NalamDesk Server with Docker 🐳

A clinic with several computers can run NalamDesk Server on its own machine
from the public image `ghcr.io/nalamdesk/nalamdesk-server` (amd64 and arm64):

```bash
curl -fsSLO https://raw.githubusercontent.com/nalamdesk/nalamdesk/master/desktop/packaging/server/compose.yaml
docker compose run --rm nalamdesk init --clinic-name "My Clinic"
docker compose up -d
```

The [self-hosting guide](docs/self-hosting.md) covers HTTPS, joining
computers, backups and upgrades.

## Desktop Development Setup 💻

Follow these steps to set up the development environment from a clean repository.

### Prerequisites
- **Node.js**: LTS version (v18+ recommended).
- **Git**: For version control.
- **Windows Build Tools**: Required for compiling native modules like `better-sqlite3`.
    - Install via admin PowerShell: `npm install --global --production windows-build-tools`
    - OR install "Desktop development with C++" workload via Visual Studio Installer.

### Setup Instructions

1.  **Clone the Repository**
    ```bash
    git clone https://github.com/nalamdesk/nalamdesk.git
    cd nalamdesk/desktop
    ```

2.  **Install Dependencies**
    This will also trigger `electron-builder install-app-deps` to recompile native modules for Electron.
    ```bash
    npm install
    ```

3.  **Run the Application**
    This command compiles CSS, starts the Angular renderer, and launches Electron.
    ```bash
    npm start
    ```

### Troubleshooting
- **Missing Styles/Tailwind**:
    - If the UI looks unstyled, manually rebuild the CSS:
      ```bash
      npm run build:css
      ```
- **Native Module Errors (`better-sqlite3`)**:
    - Ensure you have the Windows Build Tools installed.
    - Re-run `npm run postinstall` to rebuild modules against the Electron header files.
- **Linux install**: Use the `.deb` from Feature CI (`sudo apt install ./nalamdesk-desktop_*_amd64.deb`). The AppImage needs FUSE 2; if it does not start, install the `.deb` instead of extracting the squashfs. In-app upgrades apply via AppImage; `.deb` installs fall back to the download page (no apt repo).
- **Linux `ENCRYPTION_UNAVAILABLE`**: The packaged app selects `gnome-libsecret` at process start. Install `libsecret-1-0` and `gnome-keyring`. Do not use `--password-store=basic`.
- **Database**:
    - A local SQLite database `nalamdesk.db` is automatically created in the `desktop` directory (dev) or `%APPDATA%` (prod) on first run.

## Cloud Deployment
The cloud runs on AWS CDK in ap-south-1. Deploy the shared Core stacks first
([cloud/core](./cloud/core/README.md)), then the ABDM relay
([cloud/relay](./cloud/relay/README.md)).

## Self-hosting NalamDesk Server
Run the clinic's server with Docker, a Debian/Ubuntu package or a Windows
service. See the **[self-hosting guide](./docs/self-hosting.md)**.

## Documentation
See **[Testing Strategy](./cloud/documentation/docs/developer-guide/testing-strategy.md)** for detailed Testing Architecture.
The user and operator docs are published at **https://docs.nalamdesk.com** (source in `cloud/documentation`).
See **[ADR 0001: NalamDesk Server](./docs/architecture/0001-headless-server.md)** for the headless server and client model, with [server-network](./docs/architecture/server-network.md) and [server-clients](./docs/architecture/server-clients.md) for how it is built.

## License

AGPL-3.0-only. See [LICENSE](./LICENSE). The desktop app bundles the
same license at `desktop/LICENSE`.
