import { ForbiddenException } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mergePlanItem, registerTripTools, withTransportTimes } from './trips.tools';

async function connect(trips: Record<string, jest.Mock>, bookingExtract: any = {}) {
  const server = new McpServer({ name: 't', version: '1' });
  registerTripTools(server, { userId: 7, trips: trips as any, bookingExtract });
  const client = new Client({ name: 'c', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const call = async (c: Client, name: string, args: any) => {
  const r: any = await c.callTool({ name, arguments: args });
  return { isError: !!r.isError, text: r.content?.[0]?.text as string };
};

describe('herramientas MCP de viajes', () => {
  it('expone todas las operaciones de viaje de la app', async () => {
    const c = await connect({});
    const names = (await c.listTools()).tools.map((t) => t.name);
    for (const n of [
      'list_trips', 'get_trip', 'create_trip', 'update_trip', 'delete_trip',
      'add_plan_item', 'update_plan_item', 'delete_plan_item', 'set_plan_item_payment_status', 'add_flight_by_number',
      'extract_booking_from_text', 'attach_transactions', 'detach_transactions',
      'create_trip_note', 'create_trip_task', 'toggle_trip_task', 'create_trip_document', 'add_trip_gallery_photo',
      'create_trip_contact', 'seed_trip_checklist', 'invite_trip_member', 'respond_trip_invite', 'export_trip_pdf',
    ]) expect(names).toContain(n);
    const del = (await c.listTools()).tools.find((t) => t.name === 'delete_trip')!;
    expect(del.annotations?.destructiveHint).toBe(true);
  });

  it('create_trip valida con los DTO y llama al servicio con el usuario del MCP', async () => {
    const createTrip = jest.fn().mockResolvedValue({ id: 1, name: 'Japón' });
    const c = await connect({ createTrip });
    const ok = await call(c, 'create_trip', { name: 'Japón', destination: 'JP', status: 'planning', startDate: '2027-04-01' });
    expect(ok.isError).toBe(false);
    expect(createTrip).toHaveBeenCalledWith(7, expect.objectContaining({ name: 'Japón', destination: 'JP' }));

    const bad = await call(c, 'create_trip', { name: 'X', startDate: 'no-es-fecha' });
    expect(bad.isError).toBe(true);
    expect(createTrip).toHaveBeenCalledTimes(1);
  });

  it('comprueba acceso al viaje antes de tocar notas y traduce los errores', async () => {
    const assertTripOwnership = jest.fn().mockRejectedValue(new ForbiddenException());
    const createTripNote = jest.fn();
    const c = await connect({ assertTripOwnership, createTripNote });
    const r = await call(c, 'create_trip_note', { tripId: 9, body: 'hola' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/sin acceso/);
    expect(assertTripOwnership).toHaveBeenCalledWith(7, 9);
    expect(createTripNote).not.toHaveBeenCalled();
  });

  it('update_plan_item conserva los campos no indicados', async () => {
    const existing = {
      id: 5, tripId: 1, type: 'accommodation', title: 'Hotel', day: '2027-04-02T00:00:00.000Z', location: 'Tokio', cost: '120.5', currency: 'EUR',
      logistics: true, isReservation: true, accommodationDetails: { id: 3, planItemId: 5, name: 'Hotel Sakura', guests: 2 },
    };
    const getTripDetail = jest.fn().mockResolvedValue({ planItems: [existing] });
    const updatePlanItem = jest.fn().mockResolvedValue({ id: 5 });
    const c = await connect({ getTripDetail, updatePlanItem });
    const r = await call(c, 'update_plan_item', { tripId: 1, planItemId: 5, notes: 'Late check-in', accommodationDetails: { rooms: 1 } });
    expect(r.isError).toBe(false);
    const dto = updatePlanItem.mock.calls[0][3];
    expect(updatePlanItem.mock.calls[0].slice(0, 3)).toEqual([7, 1, 5]);
    expect(dto).toMatchObject({ type: 'accommodation', title: 'Hotel', location: 'Tokio', notes: 'Late check-in', cost: 120.5 });
    expect(dto.accommodationDetails).toMatchObject({ name: 'Hotel Sakura', guests: 2, rooms: 1 });
    expect(dto.accommodationDetails.id).toBeUndefined();
  });

  it('mergePlanItem no pisa day/startAt nuevos con los legacy antiguos', () => {
    const m = mergePlanItem({ type: 'activity', title: 'x', date: '2027-01-01T00:00:00.000Z', startTime: '2027-01-01T10:00:00.000Z' }, { startAt: '2027-01-03T09:00:00.000Z' });
    expect(m.startAt).toBe('2027-01-03T09:00:00.000Z');
    expect(m.date).toBeUndefined();
    expect(m.startTime).toBeUndefined();
  });

  it('transportes: copia startAt/endAt a depAt/arrAt y respeta los explícitos', () => {
    const dto = withTransportTimes({ type: 'transport_destination', startAt: 'A', endAt: 'B', destinationTransportDetails: { mode: 'car', fromName: 'Mataró' } });
    expect(dto.destinationTransportDetails).toMatchObject({ mode: 'car', fromName: 'Mataró', depAt: 'A', arrAt: 'B' });
    const keep = withTransportTimes({ startAt: 'A', destinationTransportDetails: { mode: 'bus', depAt: 'X' } });
    expect(keep.destinationTransportDetails.depAt).toBe('X');
    expect(withTransportTimes({ type: 'activity' })).toEqual({ type: 'activity' });
  });

  it('add_plan_item de un transporte guarda origen, destino y horas', async () => {
    const addPlanItem = jest.fn().mockResolvedValue({ id: 1 });
    const c = await connect({ addPlanItem });
    const r = await call(c, 'add_plan_item', {
      tripId: 1, type: 'transport_destination', title: 'Coche', startAt: '2027-01-01T08:00:00+01:00', endAt: '2027-01-01T12:00:00+01:00',
      destinationTransportDetails: { mode: 'car', fromName: 'Mataró', toName: 'Andorra' },
    });
    expect(r.isError).toBe(false);
    expect(addPlanItem.mock.calls[0][2].destinationTransportDetails).toMatchObject({ mode: 'car', fromName: 'Mataró', toName: 'Andorra', depAt: '2027-01-01T08:00:00+01:00', arrAt: '2027-01-01T12:00:00+01:00' });
  });
});
