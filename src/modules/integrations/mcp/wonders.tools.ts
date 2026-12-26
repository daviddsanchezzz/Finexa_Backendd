import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { UpdateWonderVisitDto } from '../../world/dto/update-wonder-visit.dto';
import { WorldService } from '../../world/world.service';
import { errorMessage, toDto } from './trips.tools';

const reply = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });
const run = async (fn: () => Promise<unknown>) => {
  try {
    return reply(await fn());
  } catch (e) {
    return { isError: true, content: [{ type: 'text' as const, text: `Error: ${errorMessage(e)}` }] };
  }
};

/** Maravillas del mundo: el catálogo con las visitas del usuario, y marcarlas o desmarcarlas. */
export function registerWonderTools(server: McpServer, { userId, world }: { userId: number; world: WorldService }) {
  server.registerTool(
    'list_wonders',
    { description: 'Las 21 maravillas del mundo (modernas, antiguas y naturales) y cuáles ha visitado el usuario.', inputSchema: {}, annotations: { readOnlyHint: true } },
    () => run(() => world.getWonders(userId)),
  );

  server.registerTool(
    'set_wonder',
    {
      description: 'Marca una maravilla como visitada (con fecha y viaje opcionales) o quita la visita.',
      inputSchema: {
        key: z.string().describe('Clave de list_wonders, p. ej. colosseum'),
        visited: z.boolean(),
        visitedAt: z.string().optional().describe('Fecha ISO de la visita'),
        tripId: z.number().int().positive().nullable().optional().describe('Viaje en el que se visitó; null para ninguno'),
      },
      annotations: { idempotentHint: true },
    },
    ({ key, visited, visitedAt, tripId }) =>
      run(async () => {
        // `upsertWonderVisit` reemplaza la visita entera: se conservan la foto y lo que no se indique.
        const now = (await world.getWonders(userId)).find((w) => w.key === key);
        const dto = await toDto(UpdateWonderVisitDto, {
          visited,
          visitedAt: visitedAt ?? now?.visitedAt ?? undefined,
          tripId: (tripId === undefined ? now?.tripId : tripId) ?? undefined,
          photoUrl: now?.photoUrl ?? undefined,
          photoOffset: now?.photoOffset ?? undefined,
          photoOffsetX: now?.photoOffsetX ?? undefined,
        });
        return world.upsertWonderVisit(userId, key, dto);
      }),
  );
}
