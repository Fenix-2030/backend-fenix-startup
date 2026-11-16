import type { PrismaClient } from '@prisma/client';
import type { MatchesService } from '../../src/modules/matches/service';
import * as matchValidation from '../../src/modules/matches/validation';
import { santiagoMinutesOfDay } from '../../src/utils/santiagoDate';
import { DEMO_MATCHES, DEMO_USERS } from '../../src/scripts/demoData';
import {
  checkSeedGuard,
  main,
  planDemo,
  santiagoInstant,
  seedDemo,
  weekAnchor,
  type SeedDeps,
} from '../../src/scripts/seedDemo';

/**
 * SCRUM-189 · lógica del seed de demo sin base (la integración real contra
 * Postgres vive en tests/integration/seedDemo.int.test.ts).
 */
const PW = 'x'.repeat(10);
const DB_URL = 'postgresql://u@127.0.0.1:1/fenix_unit';
// Martes 2026-11-17 15:00 en Chile (UTC−3).
const NOW = new Date('2026-11-17T18:00:00.000Z');

describe('checkSeedGuard', () => {
  it.each([
    [{ NODE_ENV: 'production', ALLOW_DEMO_SEED: '1', DEMO_SEED_PASSWORD: PW, DATABASE_URL: DB_URL }, 'NODE_ENV=production'],
    [{ DEMO_SEED_PASSWORD: PW, DATABASE_URL: DB_URL }, 'ALLOW_DEMO_SEED=1'],
    [{ ALLOW_DEMO_SEED: 'yes', DEMO_SEED_PASSWORD: PW, DATABASE_URL: DB_URL }, 'ALLOW_DEMO_SEED=1'],
    [{ ALLOW_DEMO_SEED: '1', DATABASE_URL: DB_URL }, 'DEMO_SEED_PASSWORD'],
    [{ ALLOW_DEMO_SEED: '1', DEMO_SEED_PASSWORD: 'corta', DATABASE_URL: DB_URL }, 'DEMO_SEED_PASSWORD'],
    [{ ALLOW_DEMO_SEED: '1', DEMO_SEED_PASSWORD: 'x'.repeat(73), DATABASE_URL: DB_URL }, 'DEMO_SEED_PASSWORD'],
    [{ ALLOW_DEMO_SEED: '1', DEMO_SEED_PASSWORD: PW }, 'DATABASE_URL'],
  ])('rechaza %o sin mostrar valores', (env, reason) => {
    const result = checkSeedGuard(env);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.reason).toContain(reason);
    expect(JSON.stringify(result)).not.toContain(PW);
  });

  it('acepta con ALLOW_DEMO_SEED=1, contraseña válida y DATABASE_URL', () => {
    expect(checkSeedGuard({ ALLOW_DEMO_SEED: '1', DEMO_SEED_PASSWORD: PW, DATABASE_URL: DB_URL })).toEqual({ ok: true, password: PW });
  });
});

describe('fechas del plan', () => {
  it('el ancla es el lunes de la semana en Chile (también un domingo y un lunes)', () => {
    expect(weekAnchor(NOW)).toEqual({ year: 2026, month: 11, day: 16 });
    expect(weekAnchor(new Date('2026-11-23T02:00:00.000Z'))).toEqual({ year: 2026, month: 11, day: 16 }); // domingo 23:00
    expect(weekAnchor(new Date('2026-11-23T03:00:00.000Z'))).toEqual({ year: 2026, month: 11, day: 23 }); // lunes 00:00
  });

  it('santiagoInstant da la hora local pedida, incluso el día que empieza a la 01:00 (cambio de hora de septiembre)', () => {
    const anchor = { year: 2026, month: 9, day: 6 }; // domingo 2026-09-06: el reloj salta de 00:00 a 01:00
    expect(santiagoMinutesOfDay(santiagoInstant(anchor, 0, 8 * 60))).toBe(8 * 60);
    expect(santiagoInstant({ year: 2026, month: 11, day: 16 }, 1, 20 * 60).toISOString()).toBe('2026-11-17T23:00:00.000Z');
  });

  it('planDemo acepta el plan real y rechaza ventana, media hora y solapes', () => {
    const anchor = weekAnchor(NOW);
    expect(planDemo(anchor)).toHaveLength(DEMO_MATCHES.length);
    const base = DEMO_MATCHES[0];
    expect(() => planDemo(anchor, [{ ...base, minute: 7 * 60 + 30 }])).toThrow('ventana');
    expect(() => planDemo(anchor, [{ ...base, minute: 19 * 60 + 15 }])).toThrow('ventana');
    expect(() => planDemo(anchor, [base, { ...base, minute: base.minute + 60 }])).toThrow('solapados');
    // Contiguos o en otra cancha: válidos.
    expect(planDemo(anchor, [base, { ...base, minute: base.minute + 90 }, { ...base, venue: 'sanmiguel' }])).toHaveLength(3);
  });

  it('planDemo rechaza un texto del Muro ofensivo o vacío', () => {
    jest.isolateModules(() => {
      jest.doMock('../../src/scripts/demoData', () => {
        const actual = jest.requireActual('../../src/scripts/demoData');
        return { ...actual, DEMO_COMMENTS: [{ post: 0, author: 'matias.soto', body: '   ' }] };
      });
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const isolated = require('../../src/scripts/seedDemo') as typeof import('../../src/scripts/seedDemo');
      expect(() => isolated.planDemo(weekAnchor(NOW))).toThrow('Texto de demo inválido');
    });
    jest.dontMock('../../src/scripts/demoData');
  });
});

type Fn = jest.Mock;
interface FakeDb {
  comuna: { count: Fn };
  user: { findUnique: Fn; upsert: Fn };
  userComuna: { createMany: Fn };
  team: { findFirst: Fn; create: Fn };
  teamMember: { createMany: Fn };
  teamComuna: { createMany: Fn };
  venue: { findFirst: Fn; create: Fn };
  match: { findFirst: Fn; create: Fn };
  post: { findFirst: Fn; create: Fn };
  postComment: { findFirst: Fn; create: Fn };
  postCheer: { createMany: Fn };
  $disconnect: Fn;
}

/** `existing` = segunda corrida: todo lo buscado ya existe. */
function fakeDb(existing: boolean, matchStatus = 'confirmado'): FakeDb {
  let seq = 0;
  const row = (extra: object = {}) => jest.fn(async () => ({ id: `id${(seq += 1)}`, ...extra }));
  const find = (extra: object = {}) => (existing ? row(extra) : jest.fn(async () => null));
  return {
    comuna: { count: jest.fn(async () => 4) },
    user: { findUnique: find(), upsert: row() },
    userComuna: { createMany: jest.fn(async () => ({ count: 0 })) },
    team: { findFirst: find(), create: row() },
    teamMember: { createMany: jest.fn(async () => ({ count: 0 })) },
    teamComuna: { createMany: jest.fn(async () => ({ count: 0 })) },
    venue: { findFirst: find(), create: row() },
    match: { findFirst: find({ status: matchStatus }), create: jest.fn(async (args: { data: { status: string } }) => ({ id: `m${(seq += 1)}`, status: args.data.status })) },
    post: { findFirst: find(), create: row() },
    postComment: { findFirst: find(), create: row() },
    postCheer: { createMany: jest.fn(async (args: { data: unknown[] }) => ({ count: existing ? 0 : args.data.length })) },
    $disconnect: jest.fn(async () => undefined),
  };
}

function fakeMatches(): { create: Fn; respond: Fn } {
  let seq = 0;
  return {
    create: jest.fn(async () => ({ id: `svc${(seq += 1)}`, status: 'propuesto' })),
    respond: jest.fn(async () => ({ status: 'confirmado' })),
  };
}

const asDb = (db: FakeDb) => db as unknown as PrismaClient;
const asSvc = (svc: ReturnType<typeof fakeMatches>) => svc as unknown as MatchesService;

describe('seedDemo', () => {
  it('base vacía: crea todo; futuros por el servicio (confirmados con accept del rival) y el resto directo', async () => {
    const db = fakeDb(false);
    const svc = fakeMatches();
    const summary = await seedDemo(asDb(db), asSvc(svc), PW, NOW);
    expect(summary.created).toEqual({ users: 6, teams: 4, venues: 4, matches: 9, posts: 10, comments: 10, cheers: 20 });
    expect(summary.emails).toHaveLength(DEMO_USERS.length);
    expect(svc.create).toHaveBeenCalledTimes(4);
    expect(svc.respond).toHaveBeenCalledTimes(3);
    expect(db.match.create).toHaveBeenCalledTimes(5);
    expect(db.user.upsert.mock.calls[0][0].update).toEqual({});
    const hashes = new Set(db.user.upsert.mock.calls.map((c) => c[0].create.passwordHash));
    expect(hashes.size).toBe(1);
    expect([...hashes][0]).not.toContain(PW);
    const late = db.match.create.mock.calls.map((c) => c[0].data).filter((d) => d.lateCancellation);
    expect(late).toHaveLength(1);
    expect(late[0].cancelledById).toEqual(expect.any(String));
    const teamPost = db.post.create.mock.calls.map((c) => c[0].data).find((d) => d.audienceType === 'team');
    expect(teamPost).toEqual(expect.objectContaining({ teamId: expect.any(String) }));
    expect(teamPost).not.toHaveProperty('comunaId');
  });

  it('segunda corrida: no crea nada', async () => {
    const db = fakeDb(true);
    const svc = fakeMatches();
    const summary = await seedDemo(asDb(db), asSvc(svc), PW, NOW);
    expect(summary.created).toEqual({ users: 0, teams: 0, venues: 0, matches: 0, posts: 0, comments: 0, cheers: 0 });
    expect(svc.create).not.toHaveBeenCalled();
    expect(svc.respond).not.toHaveBeenCalled();
    expect(db.user.upsert).not.toHaveBeenCalled();
  });

  it('completa una corrida a medias: un confirmado que quedó propuesto se acepta', async () => {
    const svc = fakeMatches();
    await seedDemo(asDb(fakeDb(true, 'propuesto')), asSvc(svc), PW, NOW);
    expect(svc.respond).toHaveBeenCalledTimes(DEMO_MATCHES.filter((m) => m.status === 'confirmado').length);
    expect(svc.respond.mock.calls.every((c) => c[2] === 'accept')).toBe(true);
  });

  it('sin el catálogo de comunas falla antes de escribir', async () => {
    const db = fakeDb(false);
    db.comuna.count.mockResolvedValueOnce(0);
    await expect(seedDemo(asDb(db), asSvc(fakeMatches()), PW, NOW)).rejects.toThrow('comunas');
    expect(db.user.upsert).not.toHaveBeenCalled();
  });

  it('un partido futuro que la validación del POST rechaza corta el seed con el motivo', async () => {
    const spy = jest
      .spyOn(matchValidation, 'validateCreateMatch')
      .mockReturnValueOnce({ errors: [{ field: 'startAt', message: 'motivo de prueba' }], value: null });
    try {
      await expect(seedDemo(asDb(fakeDb(false)), asSvc(fakeMatches()), PW, NOW)).rejects.toThrow('motivo de prueba');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('main', () => {
  const okEnv = { ALLOW_DEMO_SEED: '1', DEMO_SEED_PASSWORD: PW, DATABASE_URL: DB_URL };

  it('guarda rechazada → 1 sin cargar Prisma', async () => {
    const load = jest.fn();
    const log = { log: jest.fn(), error: jest.fn() };
    expect(await main({ NODE_ENV: 'production' }, log, load)).toBe(1);
    expect(load).not.toHaveBeenCalled();
    expect(log.error.mock.calls[0][0]).toContain('No se escribió nada');
  });

  it('sin argumentos usa process.env y console: sin ALLOW_DEMO_SEED rechaza sin cargar Prisma', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const saved = process.env.ALLOW_DEMO_SEED;
    delete process.env.ALLOW_DEMO_SEED;
    try {
      expect(await main()).toBe(1);
      expect(spy.mock.calls[0][0]).toContain('ALLOW_DEMO_SEED=1');
    } finally {
      if (saved !== undefined) process.env.ALLOW_DEMO_SEED = saved;
      spy.mockRestore();
    }
  });

  it('éxito → 0, imprime conteos y emails sin la contraseña, y desconecta', async () => {
    const db = fakeDb(false);
    const log = { log: jest.fn(), error: jest.fn() };
    const load = async (): Promise<SeedDeps> => ({ db: asDb(db), matches: asSvc(fakeMatches()) });
    expect(await main(okEnv, log, load)).toBe(0);
    const out = JSON.stringify(log.log.mock.calls);
    expect(out).toContain('catalina.rojas@demo.fenix.invalid');
    expect(out).not.toContain(PW);
    expect(db.$disconnect).toHaveBeenCalled();
  });

  it('error al sembrar → 1 con el mensaje y desconecta', async () => {
    const db = fakeDb(false);
    db.comuna.count.mockRejectedValueOnce(new Error('sin conexión'));
    const log = { log: jest.fn(), error: jest.fn() };
    expect(await main(okEnv, log, async () => ({ db: asDb(db), matches: asSvc(fakeMatches()) }))).toBe(1);
    expect(log.error.mock.calls[0][0]).toContain('sin conexión');
    expect(db.$disconnect).toHaveBeenCalled();

    db.comuna.count.mockRejectedValueOnce('raro');
    expect(await main(okEnv, log, async () => ({ db: asDb(db), matches: asSvc(fakeMatches()) }))).toBe(1);
    expect(log.error.mock.calls[1][0]).toContain('desconocido');
  });
});
