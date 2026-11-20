import request from 'supertest';
import {
  bearer,
  createTestApp,
  freezeMatchesClock,
  proposalBody,
  seedProposalWorld,
  type ProposalActors,
  type ProposalScenario,
} from '../../helpers/matchesTestUtils';
import { __resetMockPrisma, __storedMatches } from '../../helpers/prismaMock';
import { MESSAGE_OFFENSIVE_MESSAGE, OFFENSIVE_CONTENT_CODE } from '../../../src/modules/matches/service';
import { MESSAGE_ERROR, MESSAGE_MAX_LENGTH, validateMessage } from '../../../src/modules/matches/validation';

describe('validateMessage (SCRUM-233)', () => {
  it('ausente, null o en blanco → sin mensaje, sin error', () => {
    expect(validateMessage(undefined)).toEqual({ errors: [], value: null });
    expect(validateMessage(null)).toEqual({ errors: [], value: null });
    expect(validateMessage('  \n\t ')).toEqual({ errors: [], value: null });
  });

  it('normaliza a una sola línea y recorta', () => {
    expect(validateMessage('  ¿Revancha\r\n\r\ndel   3-3?\t ').value).toBe('¿Revancha del 3-3?');
  });

  it('280 caracteres pasa; 281 → error en el campo message', () => {
    expect(validateMessage('a'.repeat(MESSAGE_MAX_LENGTH)).errors).toEqual([]);
    expect(validateMessage('a'.repeat(MESSAGE_MAX_LENGTH + 1))).toEqual({
      errors: [{ field: 'message', message: MESSAGE_ERROR }],
      value: null,
    });
  });

  it('cuenta caracteres, no unidades UTF-16 (igual que char_length)', () => {
    expect(validateMessage('⚽'.repeat(MESSAGE_MAX_LENGTH)).errors).toEqual([]);
    expect(validateMessage('😀'.repeat(MESSAGE_MAX_LENGTH)).errors).toEqual([]);
    expect(validateMessage('😀'.repeat(MESSAGE_MAX_LENGTH + 1)).errors).toHaveLength(1);
  });

  it('un valor que no es texto → error', () => {
    for (const raw of [42, true, ['hola'], { text: 'hola' }]) {
      expect(validateMessage(raw).errors).toEqual([{ field: 'message', message: MESSAGE_ERROR }]);
    }
  });
});

describe('POST /api/matches — mensaje al capitán rival (SCRUM-233)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    freezeMatchesClock();
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function propose(message?: unknown): request.Test {
    const body: Record<string, unknown> = { ...proposalBody(scenario) };
    if (message !== undefined) {
      body.message = message;
    }
    return request(app).post('/api/matches').set('Authorization', bearer(actors.proposer)).send(body);
  }

  it('sin message el desafío se crea igual que hoy, con message: null', async () => {
    const res = await propose();
    expect(res.status).toBe(201);
    expect(res.body.data.message).toBeNull();
    expect(__storedMatches()[0].message).toBeNull();
  });

  it('con message → 201, se guarda normalizado y vuelve en el detalle', async () => {
    const res = await propose('  ¿Revancha del 3-3?\nNosotros ponemos la cancha. ');
    expect(res.status).toBe(201);
    expect(res.body.data.message).toBe('¿Revancha del 3-3? Nosotros ponemos la cancha.');
    expect(__storedMatches()[0].message).toBe('¿Revancha del 3-3? Nosotros ponemos la cancha.');
  });

  it('281 caracteres → 400 con el error en message y sin filas', async () => {
    const res = await propose('a'.repeat(281));
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'message', message: MESSAGE_ERROR }]);
    expect(__storedMatches()).toHaveLength(0);
  });

  it('contenido ofensivo → 422 OFFENSIVE_CONTENT y sin filas', async () => {
    const res = await propose('c t m');
    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual([
      { field: 'message', code: OFFENSIVE_CONTENT_CODE, message: MESSAGE_OFFENSIVE_MESSAGE },
    ]);
    expect(__storedMatches()).toHaveLength(0);
  });

  describe('quién lo ve', () => {
    let matchId: string;

    beforeEach(async () => {
      const res = await propose('¿Revancha?');
      matchId = res.body.data.id as string;
    });

    async function detailMessage(user: ProposalActors[keyof ProposalActors]): Promise<unknown> {
      const res = await request(app).get(`/api/matches/${matchId}`).set('Authorization', bearer(user));
      expect(res.status).toBe(200);
      return res.body.data.message;
    }

    it('los dos capitanes lo ven en el detalle', async () => {
      expect(await detailMessage(actors.proposer)).toBe('¿Revancha?');
      expect(await detailMessage(actors.rivalCaptain)).toBe('¿Revancha?');
    });

    it('un jugador que no es capitán recibe null', async () => {
      expect(await detailMessage(actors.proposerPlayer)).toBeNull();
      expect(await detailMessage(actors.rivalPlayer)).toBeNull();
    });

    it('la bandeja lo trae para el capitán rival y null para un jugador', async () => {
      const inbox = await request(app)
        .get('/api/matches?scope=received')
        .set('Authorization', bearer(actors.rivalCaptain));
      expect(inbox.status).toBe(200);
      expect(inbox.body.data.matches[0].message).toBe('¿Revancha?');

      const asPlayer = await request(app).get('/api/matches').set('Authorization', bearer(actors.rivalPlayer));
      expect(asPlayer.status).toBe(200);
      expect(asPlayer.body.data.matches[0].message).toBeNull();
    });
  });
});
