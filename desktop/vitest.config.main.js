module.exports = {
    test: {
        globals: true,
        environment: 'node',
        include: ['src/main/**/*.spec.ts', 'src/shared/**/*.spec.ts', 'src/server/**/*.spec.ts', 'src/sealed/**/*.spec.ts'],
        reporters: ['default', 'json', 'html'],
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json', 'html', 'lcov'],
            reportsDirectory: './coverage/main',
            include: ['src/main/**/*.ts', 'src/shared/**/*.ts', 'src/server/**/*.ts', 'src/sealed/**/*.ts'],
            exclude: [
                'src/main/**/*.spec.ts',
                'src/main/**/*.test.ts',
                'src/shared/**/*.spec.ts',
                'src/server/**/*.spec.ts',
                '**/node_modules/**',
                '**/dist/**',
            ],
        },
        exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/web/**'],
    },
};
