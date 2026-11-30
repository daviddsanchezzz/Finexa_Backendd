import { BadRequestException, HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { TripsService } from '../../trips/trips.service';
import { BookingExtractService } from '../../trips/ai-extract/booking-extract.service';
import { CreateTripDto, UpdateTripDto } from '../../trips/dto/create-trip.dto';
import { CreateTripPlanItemDto, PaymentStatus, TripPlanItemType } from '../../trips/dto/create-trip-plan-item.dto';
import { CreateTripNoteDto, CreateTripTaskDto, TaskStatus, UpdateTripNoteDto, UpdateTripTaskDto } from '../../trips/dto/trip-notes-tasks.dto';
import { CreateTripDocumentDto, UpdateTripDocumentDto } from '../../trips/dto/trip-document.dto';
import { CreateTripGalleryPhotoDto } from '../../trips/dto/trip-gallery-photo.dto';
import { CreateTripContactDto, UpdateTripContactDto } from '../../trips/dto/trip-contact.dto';
import {
  CreateTripChecklistItemDto,
  SeedTripChecklistDto,
  UpdateTripChecklistItemDto,
} from '../../trips/dto/trip-checklist.dto';
import { InviteTripMemberDto } from '../../trips/dto/invite-trip-member.dto';
import { AttachTransactionsDto } from '../../trips/dto/attach-transactions.dto';

export interface TripToolsContext {
  userId: number;
  trips: TripsService;
  bookingExtract: BookingExtractService;
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

/** Valida con los mismos DTO (class-validator) que usa la API REST: el MCP no se salta ninguna regla. */
export async function toDto<T extends object>(cls: new () => T, data: unknown): Promise<T> {
  const instance = plainToInstance(cls, data ?? {});
  const errors = await validate(instance, { whitelist: true, forbidUnknownValues: false });
  if (errors.length) {
    const msgs = errors.flatMap((e) => Object.values(e.constraints ?? { [e.property]: 'inválido' }));
    throw new BadRequestException(msgs);
  }
  return instance;
}

const jsonSafe = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value ?? { ok: true }, jsonSafe, 2));

export const errorMessage = (e: unknown): string => {
  if (e instanceof HttpException) {
    const r = e.getResponse() as any;
    const m = typeof r === 'string' ? r : (r?.message ?? e.message);
    const detail = Array.isArray(m) ? m.join('; ') : String(m);
    return e.getStatus() === 403 ? 'Viaje o elemento no encontrado, o sin acceso.' : detail;
  }
  return e instanceof Error ? e.message : 'Error desconocido';
};

type Hint = { readOnly?: boolean; destructive?: boolean; idempotent?: boolean };

/** Cantidades de viaje (Prisma Decimal, Date…) a JSON plano para poder re-enviarlas como DTO. */
const plain = <T>(v: T): any => JSON.parse(JSON.stringify(v ?? null, jsonSafe));

const STRIP = ['id', 'planItemId', 'tripId', 'createdAt', 'updatedAt'];
const strip = (o: any) => {
  if (!o || typeof o !== 'object') return undefined;
  const copy = { ...o };
  for (const k of STRIP) delete copy[k];
  return copy;
};

/**
 * `updatePlanItem` de Finexa reemplaza el elemento entero (lo que no se envía se borra). Para que el MCP
 * permita cambios parciales, se parte del elemento actual y se superponen solo los campos indicados.
 */
export function mergePlanItem(existing: any, patch: Record<string, any>): Record<string, any> {
  const e = plain(existing) ?? {};
  const base: Record<string, any> = {
    type: e.type,
    title: e.title,
    date: e.date ?? undefined,
    startTime: e.startTime ?? undefined,
    endTime: e.endTime ?? undefined,
    day: e.day ?? undefined,
    startAt: e.startAt ?? undefined,
    endAt: e.endAt ?? undefined,
    timezone: e.timezone ?? undefined,
    location: e.location ?? undefined,
    notes: e.notes ?? undefined,
    cost: e.cost != null ? Number(e.cost) : undefined,
    currency: e.currency ?? undefined,
    paymentStatus: e.paymentStatus ?? undefined,
    logistics: e.logistics,
    isReservation: e.isReservation,
    metadata: e.metadata ?? undefined,
    flightDetails: strip(e.flightDetails),
    accommodationDetails: strip(e.accommodationDetails),
    destinationTransportDetails: strip(e.destinationTransport),
  };
  const merged: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const prev = base[k];
    const isObj = (x: any) => x && typeof x === 'object' && !Array.isArray(x);
    merged[k] = ['flightDetails', 'accommodationDetails', 'destinationTransportDetails', 'metadata'].includes(k) && isObj(prev) && isObj(v) ? { ...prev, ...v } : v;
  }
  // Si cambian solo day/startAt, los campos legacy no deben pisarlos con valores antiguos.
  if (patch.day !== undefined || patch.startAt !== undefined || patch.endAt !== undefined) {
    if (patch.date === undefined) delete merged.date;
    if (patch.startTime === undefined && patch.startAt !== undefined) delete merged.startTime;
    if (patch.endTime === undefined && patch.endAt !== undefined) delete merged.endTime;
  }
  return merged;
}

/**
 * En transportes (type=transport_destination/transport_local), la app lee origen, destino y horas de
 * `destinationTransportDetails`, no de las horas del elemento. Si el cliente solo envía startAt/endAt,
 * se copian a depAt/arrAt para que el formulario de edición no quede vacío.
 */
export function withTransportTimes<T extends Record<string, any>>(dto: T): T {
  const td = dto.destinationTransportDetails;
  if (!td || typeof td !== 'object') return dto;
  return {
    ...dto,
    destinationTransportDetails: {
      ...td,
      depAt: td.depAt ?? dto.startAt ?? dto.startTime ?? undefined,
      arrAt: td.arrAt ?? dto.endAt ?? dto.endTime ?? undefined,
    },
  };
}

// ---------------------------------------------------------------------------
// Esquemas zod (lo que ve el modelo)
// ---------------------------------------------------------------------------

const id = (what: string) => z.number().int().positive().describe(what);
const tripId = id('ID del viaje');
const iso2 = z.string().length(2).describe('Código de país ISO 3166-1 alfa-2 (ES, IT, JP…)');
const dateStr = z.string().describe('Fecha ISO 8601 (YYYY-MM-DD o con hora)');
const currencyStr = z.string().regex(/^[A-Z]{3}$/).describe('Moneda ISO 4217 en mayúsculas (EUR, USD…)');
const continent = z.enum(['europe', 'africa', 'asia', 'north_america', 'south_america', 'oceania', 'antarctica']);

const countryStay = z.object({
  country: iso2,
  continent: continent.optional(),
  startDate: dateStr.optional(),
  endDate: dateStr.optional(),
});

const tripFields = {
  name: z.string().describe('Nombre del viaje'),
  destination: iso2.optional().describe('País principal (ISO2). Si das countryStays se deduce'),
  continent: continent.optional(),
  status: z.enum(['seen', 'wishlist', 'planning']).optional().describe('seen = ya hecho, wishlist = pendiente de planificar, planning = en preparación'),
  autoStatus: z.boolean().optional().describe('true = volver al estado automático según fechas'),
  year: z.number().int().optional(),
  startDate: dateStr.optional(),
  endDate: dateStr.optional(),
  companions: z.array(z.string()).optional().describe('Nombres de acompañantes (texto libre)'),
  budget: z.number().optional().describe('Presupuesto en la moneda del viaje'),
  cost: z.number().optional().describe('Coste total manual en la moneda del viaje'),
  currency: currencyStr.optional().describe('Moneda del viaje; por defecto la base del usuario'),
  coverImageUrl: z.string().optional(),
  countryStays: z.array(countryStay).optional().describe('Reemplaza TODAS las estancias por país del viaje (cada una con su rango de fechas)'),
};

const accommodationDetails = z.object({
  name: z.string().optional(),
  address: z.string().optional(),
  city: z.string().optional(),
  country: z.string().optional(),
  checkInAt: dateStr.optional(),
  checkOutAt: dateStr.optional(),
  guests: z.number().int().min(0).optional(),
  rooms: z.number().int().min(0).optional(),
  bookingRef: z.string().optional(),
  phone: z.string().optional(),
  website: z.string().optional(),
  coverImageUrl: z.string().optional(),
  metadata: z.record(z.string(), z.any()).optional(),
});

const planItemFields = {
  type: z.enum(Object.values(TripPlanItemType) as [string, ...string[]]).describe('Tipo de elemento del plan (flight, accommodation, restaurant, museum, activity, expense…)'),
  title: z.string(),
  day: dateStr.optional().describe('Día del plan (YYYY-MM-DD)'),
  startAt: dateStr.optional().describe('Inicio ISO 8601'),
  endAt: dateStr.optional().describe('Fin ISO 8601'),
  timezone: z.string().optional().describe('Zona horaria IANA, p. ej. Europe/Madrid'),
  location: z.string().optional(),
  notes: z.string().optional(),
  cost: z.number().optional().describe('Coste del elemento'),
  currency: currencyStr.optional(),
  paymentStatus: z.enum(['pending', 'paid']).optional(),
  logistics: z.boolean().optional().describe('true si es logística (vuelo, alojamiento, transporte)'),
  isReservation: z.boolean().optional(),
  metadata: z.record(z.string(), z.any()).optional(),
  accommodationDetails: accommodationDetails.optional().describe('Solo para type=accommodation'),
  flightDetails: z.record(z.string(), z.any()).optional().describe('Solo para type=flight (aerolínea, número, aeropuertos, horas…)'),
  destinationTransportDetails: z
    .object({
      mode: z.enum(['train', 'bus', 'car', 'ferry', 'other']).describe('Obligatorio. Los vuelos van como type=flight'),
      fromName: z.string().optional().describe('Origen (ciudad o lugar)'),
      toName: z.string().optional().describe('Destino (ciudad o lugar)'),
      depAt: dateStr.optional().describe('Salida; por defecto startAt'),
      arrAt: dateStr.optional().describe('Llegada; por defecto endAt'),
      company: z.string().optional(),
      bookingRef: z.string().optional(),
      metadata: z.record(z.string(), z.any()).optional(),
    })
    .optional()
    .describe('Para type=transport_destination o transport_local: modo, origen, destino y horas'),
  attachments: z
    .array(z.object({ kind: z.string(), url: z.string(), filename: z.string().optional(), mimeType: z.string().optional(), sizeBytes: z.number().int().optional() }))
    .optional(),
};

const checklistCategory = z.enum(['ropa', 'documentos', 'electronica', 'otros']);
const documentType = z.enum([
  'travel_insurance',
  'car_rental',
  'accommodation_booking',
  'activity_booking',
  'visa',
  'vaccine',
  'ehic',
  'private_health_insurance',
  'driving_license',
  'driving_license_international',
]);

// ---------------------------------------------------------------------------
// Registro de herramientas
// ---------------------------------------------------------------------------

export function registerTripTools(server: McpServer, ctx: TripToolsContext) {
  const { userId, trips } = ctx;

  const own = (tid: number) => trips.assertTripOwnership(userId, tid);

  function tool(name: string, title: string, description: string, shape: z.ZodRawShape, hint: Hint, run: (a: any) => Promise<unknown>) {
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: shape,
        annotations: {
          readOnlyHint: !!hint.readOnly,
          destructiveHint: !!hint.destructive,
          idempotentHint: !!hint.idempotent,
          openWorldHint: false,
        },
      },
      async (args: any) => {
        try {
          return { content: [{ type: 'text' as const, text: text(await run(args)) }] };
        } catch (e) {
          return { isError: true, content: [{ type: 'text' as const, text: `Error: ${errorMessage(e)}` }] };
        }
      },
    );
  }

  const READ: Hint = { readOnly: true, idempotent: true };
  const WRITE: Hint = {};
  const IDEMP: Hint = { idempotent: true };
  const DELETE: Hint = { destructive: true };

  // ===== Viajes =====
  tool('list_trips', 'Listar viajes', 'Lista los viajes del usuario (propios y compartidos). Opcionalmente filtra por país ISO2.', { country: iso2.optional() }, READ, (a) =>
    trips.getTrips(userId, a.country),
  );
  tool('get_trip', 'Detalle de viaje', 'Detalle completo de un viaje: plan, notas, tareas, gastos, acompañantes y estancias por país.', { tripId }, READ, (a) =>
    trips.getTripDetail(userId, a.tripId),
  );
  tool('get_trips_summary', 'Resumen de viajes', 'Resumen global: viajes hechos, países, gasto total, etc.', {}, READ, () => trips.getSummary(userId));
  tool('get_continents_stats', 'Estadísticas por continente', 'Países y viajes agrupados por continente.', {}, READ, () => trips.getContinentsStats(userId));
  tool('create_trip', 'Crear viaje', 'Crea un viaje nuevo. Solo el nombre es obligatorio.', tripFields, WRITE, async (a) =>
    trips.createTrip(userId, await toDto(CreateTripDto, a)),
  );
  tool(
    'update_trip',
    'Editar viaje',
    'Edita campos de un viaje (solo se cambian los que envíes). countryStays reemplaza todas las estancias.',
    { tripId, ...Object.fromEntries(Object.entries(tripFields).map(([k, v]) => [k, k === 'name' ? v.optional() : v])) },
    IDEMP,
    async ({ tripId: tid, ...rest }) => trips.updateTrip(userId, tid, await toDto(UpdateTripDto, rest)),
  );
  tool('delete_trip', 'Eliminar viaje', 'Elimina un viaje y todo su contenido. Irreversible: confirma con el usuario antes.', { tripId }, DELETE, (a) =>
    trips.deleteTrip(userId, a.tripId),
  );

  // ===== Plan =====
  tool('add_plan_item', 'Añadir al plan', 'Añade un elemento al plan del viaje (vuelo, alojamiento, actividad, restaurante, gasto…).', { tripId, ...planItemFields }, WRITE, async ({ tripId: tid, ...rest }) =>
    trips.addPlanItem(userId, tid, await toDto(CreateTripPlanItemDto, withTransportTimes(rest))),
  );
  tool(
    'update_plan_item',
    'Editar elemento del plan',
    'Edita un elemento del plan. Solo se cambian los campos enviados; el resto se conserva (incluidos vuelo/alojamiento/transporte).',
    {
      tripId,
      planItemId: id('ID del elemento del plan'),
      ...Object.fromEntries(Object.entries(planItemFields).map(([k, v]) => [k, v.optional()])),
    },
    IDEMP,
    async ({ tripId: tid, planItemId, ...patch }) => {
      const detail: any = await trips.getTripDetail(userId, tid);
      const existing = (detail.planItems ?? []).find((p: any) => p.id === planItemId);
      if (!existing) throw new BadRequestException('Elemento del plan no encontrado en ese viaje');
      const merged = withTransportTimes(mergePlanItem(existing, patch));
      return trips.updatePlanItem(userId, tid, planItemId, await toDto(CreateTripPlanItemDto, merged));
    },
  );
  tool('delete_plan_item', 'Quitar del plan', 'Elimina un elemento del plan. Irreversible.', { tripId, planItemId: id('ID del elemento del plan') }, DELETE, (a) =>
    trips.deletePlanItem(userId, a.tripId, a.planItemId),
  );
  tool(
    'set_plan_item_payment_status',
    'Marcar pagado/pendiente',
    'Marca un elemento del plan como pagado o pendiente de pago.',
    { tripId, planItemId: id('ID del elemento del plan'), paymentStatus: z.enum(['pending', 'paid']) },
    IDEMP,
    async (a) => {
      await own(a.tripId);
      return trips.setPaymentStatus(a.tripId, a.planItemId, a.paymentStatus as PaymentStatus);
    },
  );
  tool(
    'add_flight_by_number',
    'Añadir vuelo por número',
    'Busca un vuelo por su número y fecha (AviationStack/Aerodatabox) y lo añade al plan con todos sus datos.',
    {
      tripId,
      flightNumber: z.string().describe('Número de vuelo, p. ej. IB3170'),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fecha de salida YYYY-MM-DD'),
      cost: z.number().optional(),
      currency: currencyStr.optional(),
    },
    WRITE,
    ({ tripId: tid, ...rest }) => trips.createFlightPlanItemFromAutofill(userId, tid, rest as any),
  );
  tool(
    'extract_booking_from_text',
    'Leer reserva desde texto',
    'Con IA, extrae un borrador de reserva a partir del texto de una confirmación (correo, billete…). NO guarda nada: revisa el borrador y usa add_plan_item.',
    { tripId, text: z.string().min(1).describe('Texto de la reserva') },
    READ,
    async (a) => {
      const trip = await trips.getExtractionContext(userId, a.tripId);
      return ctx.bookingExtract.extract(userId, { text: a.text }, trip);
    },
  );

  // ===== Gastos vinculados =====
  tool(
    'attach_transactions',
    'Vincular gastos al viaje',
    'Vincula transacciones existentes de Finexa a un viaje.',
    { tripId, transactionIds: z.array(id('ID de transacción')).min(1) },
    IDEMP,
    async ({ tripId: tid, ...rest }) => trips.attachTransactions(userId, tid, await toDto(AttachTransactionsDto, rest)),
  );
  tool(
    'detach_transactions',
    'Desvincular gastos del viaje',
    'Desvincula transacciones de un viaje (no las borra).',
    { tripId, transactionIds: z.array(id('ID de transacción')).min(1) },
    IDEMP,
    async ({ tripId: tid, ...rest }) => trips.detachTransactions(userId, tid, await toDto(AttachTransactionsDto, rest)),
  );

  // ===== Notas =====
  tool('list_trip_notes', 'Listar notas', 'Notas del viaje.', { tripId }, READ, async (a) => (await own(a.tripId), trips.listTripNotes(a.tripId)));
  tool(
    'create_trip_note',
    'Crear nota',
    'Crea una nota en el viaje.',
    { tripId, title: z.string().max(120).optional(), body: z.string().min(1).max(20000), pinned: z.boolean().optional() },
    WRITE,
    async ({ tripId: tid, ...rest }) => (await own(tid), trips.createTripNote(tid, await toDto(CreateTripNoteDto, rest))),
  );
  tool(
    'update_trip_note',
    'Editar nota',
    'Edita una nota del viaje.',
    { tripId, noteId: id('ID de la nota'), title: z.string().max(120).optional(), body: z.string().min(1).max(20000).optional(), pinned: z.boolean().optional() },
    IDEMP,
    async ({ tripId: tid, noteId, ...rest }) => (await own(tid), trips.updateTripNote(tid, noteId, await toDto(UpdateTripNoteDto, rest))),
  );
  tool('pin_trip_note', 'Fijar nota', 'Fija o desfija una nota.', { tripId, noteId: id('ID de la nota'), pinned: z.boolean() }, IDEMP, async (a) => (await own(a.tripId), trips.setTripNotePinned(a.tripId, a.noteId, a.pinned)));
  tool('delete_trip_note', 'Eliminar nota', 'Elimina una nota.', { tripId, noteId: id('ID de la nota') }, DELETE, async (a) => (await own(a.tripId), trips.deleteTripNote(a.tripId, a.noteId)));

  // ===== Tareas =====
  const taskFields = {
    title: z.string().min(1).max(160),
    status: z.enum(['to_do', 'done']).optional(),
    priority: z.enum(['low', 'medium', 'high']).optional(),
    dueDate: dateStr.optional(),
  };
  tool('list_trip_tasks', 'Listar tareas', 'Tareas del viaje, opcionalmente por estado.', { tripId, status: z.enum(['to_do', 'done']).optional() }, READ, async (a) => (await own(a.tripId), trips.listTripTasks(a.tripId, a.status as TaskStatus)));
  tool('create_trip_task', 'Crear tarea', 'Crea una tarea pendiente del viaje.', { tripId, ...taskFields }, WRITE, async ({ tripId: tid, ...rest }) => (await own(tid), trips.createTripTask(tid, await toDto(CreateTripTaskDto, rest))));
  tool(
    'update_trip_task',
    'Editar tarea',
    'Edita una tarea del viaje.',
    { tripId, taskId: id('ID de la tarea'), ...Object.fromEntries(Object.entries(taskFields).map(([k, v]) => [k, v.optional()])) },
    IDEMP,
    async ({ tripId: tid, taskId, ...rest }) => (await own(tid), trips.updateTripTask(tid, taskId, await toDto(UpdateTripTaskDto, rest))),
  );
  tool('toggle_trip_task', 'Alternar tarea', 'Alterna una tarea entre pendiente y hecha.', { tripId, taskId: id('ID de la tarea') }, WRITE, async (a) => (await own(a.tripId), trips.toggleTripTaskStatus(a.tripId, a.taskId)));
  tool('delete_trip_task', 'Eliminar tarea', 'Elimina una tarea.', { tripId, taskId: id('ID de la tarea') }, DELETE, async (a) => (await own(a.tripId), trips.deleteTripTask(a.tripId, a.taskId)));

  // ===== Documentos =====
  const docFields = {
    provider: z.string().optional(),
    referenceCode: z.string().optional(),
    expiryDate: dateStr.optional(),
    country: iso2.optional().describe('País al que aplica (p. ej. un visado)'),
    metadata: z.record(z.string(), z.any()).optional(),
    fileUrl: z.string().optional(),
    fileName: z.string().optional(),
    fileMimeType: z.string().optional(),
    planItemId: z.number().int().optional().describe('Elemento del plan (type=expense) al que enlazar el coste'),
  };
  tool('list_trip_documents', 'Listar documentos', 'Documentos del viaje (seguros, visados, vacunas, reservas…).', { tripId }, READ, async (a) => (await own(a.tripId), trips.getTripDocuments(a.tripId)));
  tool('create_trip_document', 'Crear documento', 'Añade un documento al viaje.', { tripId, type: documentType, ...docFields }, WRITE, async ({ tripId: tid, ...rest }) => (await own(tid), trips.createTripDocument(tid, await toDto(CreateTripDocumentDto, rest))));
  tool('update_trip_document', 'Editar documento', 'Edita un documento del viaje.', { tripId, documentId: id('ID del documento'), ...docFields }, IDEMP, async ({ tripId: tid, documentId, ...rest }) => (await own(tid), trips.updateTripDocument(tid, documentId, await toDto(UpdateTripDocumentDto, rest))));
  tool('delete_trip_document', 'Eliminar documento', 'Elimina un documento.', { tripId, documentId: id('ID del documento') }, DELETE, async (a) => (await own(a.tripId), trips.deleteTripDocument(a.tripId, a.documentId)));

  // ===== Galería =====
  tool('list_trip_gallery', 'Listar galería', 'Fotos de la galería del viaje.', { tripId }, READ, async (a) => (await own(a.tripId), trips.getTripGalleryPhotos(a.tripId)));
  tool(
    'add_trip_gallery_photo',
    'Añadir foto',
    'Añade una foto (por URL) a la galería del viaje.',
    { tripId, url: z.string(), fileName: z.string().optional(), mimeType: z.string().optional(), dayDate: dateStr.optional().describe('Día al que pertenece; sin él va a "general"') },
    WRITE,
    async ({ tripId: tid, ...rest }) => (await own(tid), trips.createTripGalleryPhoto(tid, await toDto(CreateTripGalleryPhotoDto, rest))),
  );
  tool('delete_trip_gallery_photo', 'Eliminar foto', 'Elimina una foto de la galería.', { tripId, photoId: id('ID de la foto') }, DELETE, async (a) => (await own(a.tripId), trips.deleteTripGalleryPhoto(a.tripId, a.photoId)));

  // ===== Contactos =====
  tool('list_trip_contacts', 'Listar contactos', 'Contactos útiles del viaje.', { tripId }, READ, async (a) => (await own(a.tripId), trips.listTripContacts(a.tripId)));
  tool('create_trip_contact', 'Crear contacto', 'Añade un contacto al viaje.', { tripId, name: z.string(), phone: z.string(), notes: z.string().optional() }, WRITE, async ({ tripId: tid, ...rest }) => (await own(tid), trips.createTripContact(tid, await toDto(CreateTripContactDto, rest))));
  tool('update_trip_contact', 'Editar contacto', 'Edita un contacto.', { tripId, contactId: id('ID del contacto'), name: z.string().optional(), phone: z.string().optional(), notes: z.string().optional() }, IDEMP, async ({ tripId: tid, contactId, ...rest }) => (await own(tid), trips.updateTripContact(tid, contactId, await toDto(UpdateTripContactDto, rest))));
  tool('delete_trip_contact', 'Eliminar contacto', 'Elimina un contacto.', { tripId, contactId: id('ID del contacto') }, DELETE, async (a) => (await own(a.tripId), trips.deleteTripContact(a.tripId, a.contactId)));

  // ===== Maleta =====
  const checklistItem = z.object({ category: checklistCategory, label: z.string(), order: z.number().int().optional() });
  tool('list_trip_checklist', 'Ver maleta', 'Checklist de maleta del usuario para el viaje.', { tripId }, READ, async (a) => (await own(a.tripId), trips.listTripChecklist(a.tripId, userId)));
  tool('seed_trip_checklist', 'Rellenar maleta', 'Crea varios elementos de la maleta de una vez.', { tripId, items: z.array(checklistItem).min(1) }, WRITE, async ({ tripId: tid, ...rest }) => (await own(tid), trips.seedTripChecklist(tid, userId, await toDto(SeedTripChecklistDto, rest))));
  tool('create_trip_checklist_item', 'Añadir a la maleta', 'Añade un elemento a la maleta.', { tripId, category: checklistCategory, label: z.string(), order: z.number().int().optional() }, WRITE, async ({ tripId: tid, ...rest }) => (await own(tid), trips.createTripChecklistItem(tid, userId, await toDto(CreateTripChecklistItemDto, rest))));
  tool(
    'update_trip_checklist_item',
    'Editar maleta',
    'Cambia la etiqueta, marca/desmarca o reordena un elemento de la maleta.',
    { tripId, itemId: id('ID del elemento'), label: z.string().optional(), checked: z.boolean().optional(), order: z.number().int().optional() },
    IDEMP,
    async ({ tripId: tid, itemId, ...rest }) => (await own(tid), trips.updateTripChecklistItem(tid, userId, itemId, await toDto(UpdateTripChecklistItemDto, rest))),
  );
  tool('delete_trip_checklist_item', 'Quitar de la maleta', 'Elimina un elemento de la maleta.', { tripId, itemId: id('ID del elemento') }, DELETE, async (a) => (await own(a.tripId), trips.deleteTripChecklistItem(a.tripId, userId, a.itemId)));

  // ===== Compañeros =====
  tool('list_trip_members', 'Listar compañeros', 'Compañeros de viaje (aceptados y pendientes).', { tripId }, READ, (a) => trips.listTripMembers(userId, a.tripId));
  tool('list_trip_invite_candidates', 'Candidatos a invitar', 'Amigos que se pueden invitar al viaje.', { tripId }, READ, (a) => trips.listTripInviteCandidates(userId, a.tripId));
  tool('invite_trip_member', 'Invitar compañero', 'Invita a un amigo (por userId) al viaje. Le llegará una notificación.', { tripId, userId: id('ID del usuario a invitar') }, WRITE, async ({ tripId: tid, ...rest }) => trips.inviteTripMember(userId, tid, await toDto(InviteTripMemberDto, rest)));
  tool('remove_trip_member', 'Quitar compañero', 'Quita a un compañero del viaje (o abandona el viaje si es uno mismo).', { tripId, memberUserId: id('ID del usuario') }, DELETE, (a) => trips.removeTripMember(userId, a.tripId, a.memberUserId));
  tool('get_trip_invite', 'Ver invitación', 'Detalle de una invitación a un viaje recibida.', { memberId: id('ID de la invitación') }, READ, (a) => trips.getTripInviteDetail(userId, a.memberId));
  tool('respond_trip_invite', 'Responder invitación', 'Acepta o rechaza una invitación a un viaje.', { memberId: id('ID de la invitación'), accept: z.boolean() }, WRITE, (a) => trips.respondTripInvite(userId, a.memberId, a.accept));

  // ===== Exportación =====
  server.registerTool(
    'export_trip_pdf',
    {
      title: 'Exportar viaje a PDF',
      description: 'Genera el PDF del viaje y lo devuelve como recurso embebido.',
      inputSchema: { tripId, includeExpenses: z.boolean().default(false) },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (a: any) => {
      try {
        await own(a.tripId);
        const { base64, fileName } = await trips.exportTripToPdf(a.tripId, !!a.includeExpenses);
        return {
          content: [
            { type: 'text' as const, text: `PDF generado: ${fileName}` },
            { type: 'resource' as const, resource: { uri: `finexa://trips/${a.tripId}/${fileName}`, mimeType: 'application/pdf', blob: base64 } },
          ],
        };
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: `Error: ${errorMessage(e)}` }] };
      }
    },
  );
}
