import request from 'supertest';
import { bearerFor, createIntegrationApp, describeIntegration, prisma, resetDatabase, type IntUser } from './helpers/db';

/**
 * SCRUM-96 (security, PII): el email de los miembros de un equipo lo ve SOLO
 * el capitán, contra PostgreSQL REAL (el `select` de Prisma y el rol actual
 * del viewer, evaluado por request). Los asserts miran `res.text` para que el
 * email no aparezca en ninguna parte del JSON. `nombre` != email a propósito
 * (el helper `createUser` usa el email como nombre).
 */
describeIntegration('Email de miembros solo para el capitán (SCRUM-96, Postgres real)', () => {
  const app = createIntegrationApp();
  let captain: IntUser;
  let player1: IntUser;
  let player2: IntUser;
  let outsider: IntUser;
  let teamId: string;

  async function user(email: string, nombre: string): Promise<IntUser> {
    const row = await prisma.user.create({ data: { email, passwordHash: 'not-a-real-hash', nombre } });
    return { id: row.id, email: row.email };
  }

  const memberEmails = (): string[] => [captain.email, player1.email, player2.email];

  function getDetail(viewer: IntUser): request.Test {
    return request(app).get(`/api/teams/${teamId}`).set('Authorization', bearerFor(viewer));
  }

  function emailsOf(res: request.Response): (string | undefined)[] {
    return (res.body.data.members as { user: { email?: string } }[]).map((m) => m.user.email).sort();
  }

  beforeEach(async () => {
    await resetDatabase();
    captain = await user('c96@int.fenix.test', 'Capitán Int');
    player1 = await user('j96a@int.fenix.test', 'Jugador Uno Int');
    player2 = await user('j96b@int.fenix.test', 'Jugador Dos Int');
    outsider = await user('x96@int.fenix.test', 'Ajeno Int');
    const team = await prisma.team.create({ data: { name: 'Equipo 96', sport: 'futbol' } });
    teamId = team.id;
    await prisma.teamMember.createMany({
      data: [
        { teamId, userId: captain.id, role: 'capitan' },
        { teamId, userId: player1.id, role: 'jugador' },
        { teamId, userId: player2.id, role: 'jugador' },
      ],
    });
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  it('AC-1: un jugador no recibe ningún email (ni el propio) y ningún user tiene la clave `email`', async () => {
    const res = await getDetail(player1);

    expect(res.status).toBe(200);
    for (const email of memberEmails()) {
      expect(res.text).not.toContain(email);
    }
    expect(res.text).not.toContain('@int.fenix.test');
    for (const member of res.body.data.members as { user: Record<string, unknown> }[]) {
      expect(Object.keys(member.user).sort()).toEqual(['id', 'name']);
    }
  });

  it('AC-2: el capitán ve el email de cada miembro', async () => {
    const res = await getDetail(captain);

    expect(res.status).toBe(200);
    expect(emailsOf(res)).toEqual([...memberEmails()].sort());
  });

  it('AC-3: capitán → POST 201 y PATCH 200 con email; jugador → 403 sin email en el cuerpo', async () => {
    const playerPost = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearerFor(player1))
      .send({ email: outsider.email });
    expect(playerPost.status).toBe(403);
    expect(playerPost.text).not.toContain('@int.fenix.test');

    const playerPatch = await request(app)
      .patch(`/api/teams/${teamId}/members/${player2.id}`)
      .set('Authorization', bearerFor(player1))
      .send({ role: 'capitan' });
    expect(playerPatch.status).toBe(403);
    expect(playerPatch.text).not.toContain('@int.fenix.test');

    const add = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearerFor(captain))
      .send({ email: outsider.email });
    expect(add.status).toBe(201);
    expect(add.body.data.user).toEqual({ id: outsider.id, email: outsider.email, name: 'Ajeno Int' });

    const promote = await request(app)
      .patch(`/api/teams/${teamId}/members/${player1.id}`)
      .set('Authorization', bearerFor(captain))
      .send({ role: 'capitan' });
    expect(promote.status).toBe(200);
    expect(emailsOf(promote)).toEqual([...memberEmails(), outsider.email].sort());
  });

  it('AC-4: tras transferir la capitanía, el ex-capitán ya no ve emails y el nuevo capitán sí', async () => {
    const promote = await request(app)
      .patch(`/api/teams/${teamId}/members/${player1.id}`)
      .set('Authorization', bearerFor(captain))
      .send({ role: 'capitan' });
    expect(promote.status).toBe(200);

    const former = await getDetail(captain);
    expect(former.status).toBe(200);
    expect(former.text).not.toContain('@int.fenix.test');

    const current = await getDetail(player1);
    expect(current.status).toBe(200);
    expect(emailsOf(current)).toEqual([...memberEmails()].sort());
  });

  it('AC-5: no miembro → 404 plano; sin sesión → 401', async () => {
    const asOutsider = await getDetail(outsider);
    expect(asOutsider.status).toBe(404);
    expect(asOutsider.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });

    const anonymous = await request(app).get(`/api/teams/${teamId}`);
    expect(anonymous.status).toBe(401);
  });
});
