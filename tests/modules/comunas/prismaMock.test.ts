import { prisma, __resetMockPrisma, __seedUser, __storedUserComunas } from '../../helpers/prismaMock';

/** El mock de Prisma es fail-closed también para los modelos de comunas (SCRUM-45). */
describe('prismaMock: modelos de comunas', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('el catálogo se recarga en cada reset (52 filas, region RM)', async () => {
    const all = await prisma.comuna.findMany();
    expect(all).toHaveLength(52);
    expect(new Set(all.map((c) => c.region))).toEqual(new Set(['RM']));
  });

  it('filtros no soportados lanzan', async () => {
    const user = await __seedUser({ email: 'b@fenix.app', nombre: 'B' });
    await prisma.userComuna.createMany({ data: [{ userId: user.id, comunaId: 'macul' }] });
    await expect(prisma.comuna.findMany({ where: { nombre: 'Ñuñoa' } })).rejects.toThrow(/no soportado/);
    await expect(prisma.userComuna.findMany({ where: {} })).rejects.toThrow(/no soportado/);
    await expect(prisma.teamComuna.deleteMany({ where: { comunaId: 'nunoa' } })).rejects.toThrow(/no soportado/);
    await expect(prisma.userComuna.findMany({ where: { userId: { contains: 'x' } } })).rejects.toThrow(
      /filtro escalar no soportado/,
    );
  });

  it('createMany es atómico: PK duplicada → P2002, FK inexistente → P2003, sin escrituras parciales', async () => {
    const user = await __seedUser({ email: 'a@fenix.app', nombre: 'A' });
    await expect(
      prisma.userComuna.createMany({
        data: [
          { userId: user.id, comunaId: 'nunoa' },
          { userId: user.id, comunaId: 'nunoa' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      prisma.userComuna.createMany({
        data: [
          { userId: user.id, comunaId: 'macul' },
          { userId: user.id, comunaId: 'atlantida' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
    await expect(
      prisma.teamComuna.createMany({ data: [{ teamId: 'no-existe', comunaId: 'macul' }] }),
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(__storedUserComunas()).toEqual([]);
  });
});
