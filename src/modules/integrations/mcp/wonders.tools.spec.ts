import { registerWonderTools } from './wonders.tools';

const setup = () => {
  const tools: Record<string, (a: any) => Promise<any>> = {};
  const visit = { key: 'petra', visited: true, visitedAt: '2024-05-02T12:00:00.000Z', tripId: 4, photoUrl: 'https://x.test/a.jpg', photoOffset: 0.2, photoOffsetX: null };
  const world = { getWonders: jest.fn().mockResolvedValue([visit]), upsertWonderVisit: jest.fn().mockResolvedValue(visit) };
  registerWonderTools({ registerTool: (n: string, _o: any, fn: any) => (tools[n] = fn) } as any, { userId: 7, world: world as any });
  return { tools, world };
};

describe('maravillas en el MCP', () => {
  it('lista solo las del usuario', async () => {
    const { tools, world } = setup();
    expect(JSON.parse((await tools.list_wonders({})).content[0].text)).toHaveLength(1);
    expect(world.getWonders).toHaveBeenCalledWith(7);
  });

  it('conserva la foto y permite soltar el viaje', async () => {
    const { tools, world } = setup();
    await tools.set_wonder({ key: 'petra', visited: true, visitedAt: '2025-01-01T12:00:00Z', tripId: null });
    const dto = world.upsertWonderVisit.mock.calls[0][2];
    expect(dto).toMatchObject({ visited: true, visitedAt: '2025-01-01T12:00:00Z', photoUrl: 'https://x.test/a.jpg', photoOffset: 0.2 });
    expect(dto.tripId).toBeUndefined();
  });

  it('devuelve el error sin romper', async () => {
    const { tools, world } = setup();
    world.upsertWonderVisit.mockRejectedValue(new Error('Unknown wonder key: x'));
    expect(await tools.set_wonder({ key: 'x', visited: true })).toMatchObject({ isError: true });
  });
});
