import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { __resetMockPrisma, __storedTeams } from '../../helpers/prismaMock';

describe('POST /api/teams (SCRUM-15, AC-01/AC-02)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    captain = await seedUser('capitan@fenix.app', 'Capitán Fénix');
  });

  it('AC-01: crea el equipo y responde 201 con el creador como capitán (envelope success)', async () => {
    const res = await request(app)
      .post('/api/teams')
      .set('Authorization', bearer(captain))
      .send({ name: 'Los Pumas', sport: 'futbol' });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('success');
    const team = res.body.data;
    expect(typeof team.id).toBe('string');
    expect(team.name).toBe('Los Pumas');
    expect(team.sport).toBe('futbol');
    expect(team.logoUrl).toBeNull();
    expect(team.archived).toBe(false);
    expect(team.createdAt).toEqual(expect.any(String));
    expect(team.updatedAt).toEqual(expect.any(String));
    expect(team.members).toEqual([
      {
        userId: captain.id,
        role: 'capitan',
        joinedAt: expect.any(String),
        user: { id: captain.id, email: captain.email, name: captain.nombre },
      },
    ]);
  });

  it('AC-01: acepta los 3 deportes del enum wire (futbol|basquetbol|otro)', async () => {
    for (const sport of ['futbol', 'basquetbol', 'otro']) {
      const res = await request(app)
        .post('/api/teams')
        .set('Authorization', bearer(captain))
        .send({ name: `Equipo ${sport}`, sport });
      expect(res.status).toBe(201);
      expect(res.body.data.sport).toBe(sport);
    }
  });

  it('recorta el nombre con trim y guarda el valor recortado', async () => {
    const res = await request(app)
      .post('/api/teams')
      .set('Authorization', bearer(captain))
      .send({ name: '  Los Pumas  ', sport: 'futbol' });
    expect(res.status).toBe(201);
    expect(res.body.data.name).toBe('Los Pumas');
  });

  it('logoUrl: acepta null y URL http(s) válida; rechaza protocolos inválidos', async () => {
    const ok = await request(app)
      .post('/api/teams')
      .set('Authorization', bearer(captain))
      .send({ name: 'Con logo', sport: 'futbol', logoUrl: 'https://cdn.fenix.app/logo.png' });
    expect(ok.status).toBe(201);
    expect(ok.body.data.logoUrl).toBe('https://cdn.fenix.app/logo.png');

    const nul = await request(app)
      .post('/api/teams')
      .set('Authorization', bearer(captain))
      .send({ name: 'Logo nulo', sport: 'futbol', logoUrl: null });
    expect(nul.status).toBe(201);
    expect(nul.body.data.logoUrl).toBeNull();

    const bad = await request(app)
      .post('/api/teams')
      .set('Authorization', bearer(captain))
      .send({ name: 'Logo malo', sport: 'futbol', logoUrl: 'ftp://cdn.fenix.app/logo.png' });
    expect(bad.status).toBe(400);
  });

  it.each([
    { desc: 'name vacío', body: { name: '', sport: 'futbol' } },
    { desc: 'name solo espacios', body: { name: '   ', sport: 'futbol' } },
    { desc: 'name con 61 caracteres', body: { name: 'a'.repeat(61), sport: 'futbol' } },
    { desc: 'name no string', body: { name: 42, sport: 'futbol' } },
    { desc: 'sport inválido', body: { name: 'Los Pumas', sport: 'tenis' } },
    { desc: 'sport en mayúsculas (enum wire es lowercase exacto)', body: { name: 'Los Pumas', sport: 'FUTBOL' } },
    { desc: 'sport ausente', body: { name: 'Los Pumas' } },
    { desc: 'logoUrl con más de 2048 caracteres', body: { name: 'Los Pumas', sport: 'futbol', logoUrl: `https://cdn.fenix.app/${'a'.repeat(2048)}` } },
    { desc: 'logoUrl no string', body: { name: 'Los Pumas', sport: 'futbol', logoUrl: 123 } },
  ])('AC-02: 400 con {message} y NO se crea fila — $desc', async ({ body }) => {
    const res = await request(app)
      .post('/api/teams')
      .set('Authorization', bearer(captain))
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(typeof res.body.message).toBe('string');
    expect(__storedTeams()).toHaveLength(0);
  });
});
