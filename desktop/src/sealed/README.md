# Sealed records (being built, off by default)

A hosted NalamDesk in which our side only stores sealed saves and never holds a
key. Each staff device runs the records code on its own copy of the database.
Nothing in the desktop app, the server or the web app uses this yet.

| Folder | What it holds |
| --- | --- |
| `engine/` | SQLite's browser build, called like `better-sqlite3`, reporting the pages each save wrote |
| `../shared/sealed/` | The sealed save format: envelopes, packed pages, history rules, join codes |
| `../server/sealed-journal/` | The service that orders saves. Does not start unless `NALAMDESK_SEALED_RECORDS=1` |
| `testing/` | Runs the existing database specs on that engine |

`npm run test:browser-engine` runs the main specs with every in-memory database
on the browser engine. Specs that share a database file between connections
stay on Node's engine, because a browser holds its one database in memory.
