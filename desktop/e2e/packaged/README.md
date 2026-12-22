# Packaged join test

Joins the packaged desktop app to a staged NalamDesk Server: a self-signed
certificate, a hosted-style address behind a TLS proxy, and the two refusals.
CI runs it from `.github/workflows/packaged-join.yml`.

The app's TLS stack (Electron's) and keychain behave differently from Node and
from each other across operating systems, so unit tests cannot cover this.

```sh
npm run build:server
npm run build
node scripts/package-server.js stage --bundle-node
npx electron-builder --dir --publish never
npm run e2e:packaged
```

On Linux it needs a display, a session bus and an unlocked keyring (see the
workflow), and `release/linux-unpacked/chrome-sandbox` owned by root with mode
4755. `openssl` must be on the path. Test data only: each run makes a new
server and a new app profile in the temporary directory.
