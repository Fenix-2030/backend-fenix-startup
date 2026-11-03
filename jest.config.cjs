/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src', '<rootDir>/tests'],
  setupFiles: ['<rootDir>/tests/helpers/prismaMock.setup.ts'],
  // Los tests de integración (Postgres real) corren aparte: npm run test:integration.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/tests/integration/'],
  // SCRUM-91: el runner self-hosted (WSL) es más lento que una máquina de dev y Jest abre
  // cpus−1 workers por defecto. Con carga, tests con bcrypt/supertest superaban los 5 s por
  // defecto (run 41637375943: 2 y luego 23 timeouts sin relación con el PR). En CI se limitan
  // los workers y se da margen al timeout; en local queda igual que antes.
  ...(process.env.CI ? { maxWorkers: '50%', testTimeout: 30000 } : {}),
  collectCoverage: true,
  collectCoverageFrom: ['src/**/*.ts'],
  coverageDirectory: 'coverage',
  coverageThreshold: {
    global: {
      lines: 60,
      statements: 60,
      functions: 60,
      branches: 60,
    },
  },
};
