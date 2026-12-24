// The main specs again, with every in-memory database on the browser's SQLite.
const main = require('./vitest.config.main.js');

module.exports = {
    test: { ...main.test, setupFiles: ['src/sealed/testing/use-browser-engine.ts'] },
};
