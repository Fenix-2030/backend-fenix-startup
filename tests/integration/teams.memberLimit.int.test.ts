import request from 'supertest';
import { TEAM_MAX_MEMBERS } from '../../src/modules/teams/membershipPolicy';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  prisma,
  resetDatabase,
  seedWorld,
  type IntUser,
  type IntWorld,
} from './helpers/db';

describeIntegration('Límite global de membresías (Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let world: IntWorld;
  let teamId: string;
  let captain: IntUser;
  let extraUserSequence: number;

  beforeEach(async () => {
    await resetDatabase();
    app = createIntegrationApp();
    world = await seedWorld();
    teamId = world.rivalTeamId;
    captain = world.rivalCaptain;
    extraUserSequence = 0;
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  async function createInvite(): Promise<{ token: string; slotsLeft: number | null }> {
    const response = await request(app)
      .post(`/api/teams/${teamId}/invite-link`)
      .set('Authorization', bearerFor(captain));
    expect(response.status).toBe(200);
    return response.body.data;
  }

  async function fillTo(targetCount: number): Promise<void> {
    const currentCount = await prisma.teamMember.count({ where: { teamId } });
    const remaining = targetCount - currentCount;
    if (remaining <= 0) {
      return;
    }
    const users = await Promise.all(
      Array.from({ length: remaining }, async () => {
        extraUserSequence += 1;
        return createUser(`limit-${extraUserSequence}@int.fenix.test`);
      }),
    );
    await prisma.teamMember.createMany({
      data: users.map((user) => ({ teamId, userId: user.id, role: 'jugador' })),
    });
  }

  it('incluye al capitán en el máximo y rechaza ambas altas cuando el equipo está lleno', async () => {
    const link = await createInvite();
    await fillTo(TEAM_MAX_MEMBERS);
    const manualCandidate = await createUser('manual-full@int.fenix.test');
    const inviteCandidate = await createUser('invite-full@int.fenix.test');

    const manual = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearerFor(captain))
      .send({ email: manualCandidate.email });
    const accepted = await request(app)
      .post(`/api/invites/${link.token}/accept`)
      .set('Authorization', bearerFor(inviteCandidate));
    const captainLink = await request(app)
      .get(`/api/teams/${teamId}/invite-link`)
      .set('Authorization', bearerFor(captain));
    const publicView = await request(app).get(`/api/invites/${link.token}`);

    expect(manual.status).toBe(409);
    expect(manual.body.errors[0]).toMatchObject({ field: 'teamId', code: 'TEAM_FULL' });
    expect(accepted.status).toBe(409);
    expect(accepted.body.errors[0]).toMatchObject({ field: 'token', code: 'TEAM_FULL' });
    expect(captainLink.body.data.link.slotsLeft).toBe(0);
    expect(publicView.status).toBe(409);
    expect(publicView.body.errors[0].code).toBe('TEAM_FULL');
    expect(await prisma.teamMember.count({ where: { teamId } })).toBe(TEAM_MAX_MEMBERS);
  });

  it('preserva equipos que ya superan 40 y bloquea nuevas altas', async () => {
    await fillTo(TEAM_MAX_MEMBERS + 1);
    const link = await createInvite();
    const manualCandidate = await createUser('manual-over-limit@int.fenix.test');
    const inviteCandidate = await createUser('invite-over-limit@int.fenix.test');

    const [manual, accepted] = await Promise.all([
      request(app)
        .post(`/api/teams/${teamId}/members`)
        .set('Authorization', bearerFor(captain))
        .send({ email: manualCandidate.email }),
      request(app)
        .post(`/api/invites/${link.token}/accept`)
        .set('Authorization', bearerFor(inviteCandidate)),
    ]);

    expect(manual.status).toBe(409);
    expect(manual.body.errors[0].code).toBe('TEAM_FULL');
    expect(accepted.status).toBe(409);
    expect(accepted.body.errors[0].code).toBe('TEAM_FULL');
    expect(await prisma.teamMember.count({ where: { teamId } })).toBe(TEAM_MAX_MEMBERS + 1);
  });

  it('serializa la última plaza entre alta manual y aceptación de invitación', async () => {
    await fillTo(TEAM_MAX_MEMBERS - 1);
    const link = await createInvite();
    expect(link.slotsLeft).toBe(1);
    const manualCandidate = await createUser('manual-race@int.fenix.test');
    const inviteCandidate = await createUser('invite-race@int.fenix.test');

    const [manual, accepted] = await Promise.all([
      request(app)
        .post(`/api/teams/${teamId}/members`)
        .set('Authorization', bearerFor(captain))
        .send({ email: manualCandidate.email }),
      request(app)
        .post(`/api/invites/${link.token}/accept`)
        .set('Authorization', bearerFor(inviteCandidate)),
    ]);

    expect([201, 409]).toContain(manual.status);
    expect([200, 409]).toContain(accepted.status);
    expect(Number(manual.status === 201) + Number(accepted.status === 200)).toBe(1);
    const failed = manual.status === 409 ? manual : accepted;
    expect(failed.body.errors[0].code).toBe('TEAM_FULL');
    expect(await prisma.teamMember.count({ where: { teamId } })).toBe(TEAM_MAX_MEMBERS);
  });
});
