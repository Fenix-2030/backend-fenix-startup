import {
  assertSafeTestDatabaseUrl,
  testDatabaseUrl,
} from '../integration/helpers/safety';

/** Guard de los tests de integración (SCRUM-39): solo `fenix_test` exacto. */
describe('Guard de base de integración (SCRUM-39)', () => {
  const original = process.env.TEST_DATABASE_URL;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.TEST_DATABASE_URL;
    } else {
      process.env.TEST_DATABASE_URL = original;
    }
  });

  it.each([
    'postgresql://postgres@127.0.0.1:5433/fenix_test',
    'postgres://u:p@db.local:5432/fenix_test?schema=public',
  ])('acepta %s', (url) => {
    expect(() => assertSafeTestDatabaseUrl(url)).not.toThrow();
  });

  it.each([
    { url: 'postgresql://postgres@127.0.0.1:5433/fenix_dev', reason: 'otra base' },
    { url: 'postgresql://postgres@127.0.0.1:5433/fenix_test_2', reason: 'prefijo' },
    { url: 'postgresql://postgres@127.0.0.1:5433/FENIX_TEST', reason: 'mayúsculas' },
    { url: 'postgresql://postgres@127.0.0.1:5433/', reason: 'sin base' },
    { url: 'mysql://root@127.0.0.1/fenix_test', reason: 'otro motor' },
    { url: 'no es url', reason: 'basura' },
  ])('rechaza $reason ($url)', ({ url }) => {
    expect(() => assertSafeTestDatabaseUrl(url)).toThrow('[integration]');
  });

  it('testDatabaseUrl ignora valores vacíos', () => {
    process.env.TEST_DATABASE_URL = '   ';
    expect(testDatabaseUrl()).toBeUndefined();
    delete process.env.TEST_DATABASE_URL;
    expect(testDatabaseUrl()).toBeUndefined();
    process.env.TEST_DATABASE_URL = ' postgresql://h/fenix_test ';
    expect(testDatabaseUrl()).toBe('postgresql://h/fenix_test');
  });
});
