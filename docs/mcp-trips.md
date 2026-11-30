# MCP de viajes de Finexa

Servidor MCP (Streamable HTTP, sin estado) integrado en el backend. Permite hacer desde cualquier cliente MCP
(Claude, etc.) todo lo que la app permite sobre un viaje: crearlo, planificarlo, notas, tareas, documentos,
galería, contactos, maleta, compañeros, gastos vinculados y exportación a PDF.

- Endpoint: `POST https://<backend>/mcp`
- Autenticación: `Authorization: Bearer <FINEXA_MCP_TOKEN>` (no es el JWT de usuario).
- Sin `FINEXA_MCP_TOKEN` (mín. 32 caracteres) el endpoint responde 404: está **desactivado por defecto**.

## Variables de entorno

| Variable | Descripción |
|---|---|
| `FINEXA_MCP_TOKEN` | Token secreto (≥32 caracteres). Genera uno: `openssl rand -hex 32`. |
| `FINEXA_MCP_USER_EMAIL` | Email del usuario de Finexa en cuyo nombre actúan las herramientas. |
| `OPENAI_API_KEY` | Opcional; solo para `extract_booking_from_text` (igual que la app). |

## Autenticación (dos vías)

- **Token fijo** `Authorization: Bearer <FINEXA_MCP_TOKEN>`: para Claude Code y `curl`.
- **OAuth 2.1 (sin estado)**: la app de Claude (web/móvil) solo admite OAuth. El servidor publica
  `/.well-known/oauth-protected-resource` y `/.well-known/oauth-authorization-server`, registro dinámico de
  clientes (`/oauth/register`), `/oauth/authorize` (pide el `FINEXA_MCP_TOKEN` como contraseña, PKCE S256
  obligatorio) y `/oauth/token` (access 1 h, refresh 90 días). Solo se aceptan redirect URIs de claude.ai /
  claude.com y localhost. Todo va firmado con HMAC derivado de `FINEXA_MCP_TOKEN`: rotarlo revoca todas las sesiones.
  Opcional: `PUBLIC_BASE_URL` para fijar la URL pública si el proxy no envía `X-Forwarded-*`.

## Conectar desde Claude

App de Claude: Ajustes → Conectores → Añadir conector personalizado → URL `https://<backend>/mcp` →
Conectar; se abrirá una página de Finexa donde pegas el `FINEXA_MCP_TOKEN`. En Claude Code:

```bash
claude mcp add --transport http finexa-trips https://<backend>/mcp --header "Authorization: Bearer <token>"
```

## Herramientas

- **Viajes**: `list_trips`, `get_trip`, `get_trips_summary`, `get_continents_stats`, `create_trip`, `update_trip`, `delete_trip`
- **Plan**: `add_plan_item`, `update_plan_item` (parcial: conserva lo no indicado), `delete_plan_item`,
  `set_plan_item_payment_status`, `add_flight_by_number`, `extract_booking_from_text` (borrador con IA; no guarda)
- **Gastos**: `attach_transactions`, `detach_transactions`
- **Notas**: `list_trip_notes`, `create_trip_note`, `update_trip_note`, `pin_trip_note`, `delete_trip_note`
- **Tareas**: `list_trip_tasks`, `create_trip_task`, `update_trip_task`, `toggle_trip_task`, `delete_trip_task`
- **Documentos**: `list_trip_documents`, `create_trip_document`, `update_trip_document`, `delete_trip_document`
- **Galería**: `list_trip_gallery`, `add_trip_gallery_photo`, `delete_trip_gallery_photo`
- **Contactos**: `list_trip_contacts`, `create_trip_contact`, `update_trip_contact`, `delete_trip_contact`
- **Maleta**: `list_trip_checklist`, `seed_trip_checklist`, `create_trip_checklist_item`, `update_trip_checklist_item`, `delete_trip_checklist_item`
- **Compañeros**: `list_trip_members`, `list_trip_invite_candidates`, `invite_trip_member`, `remove_trip_member`, `get_trip_invite`, `respond_trip_invite`
- **Exportar**: `export_trip_pdf` (PDF como recurso embebido)

Las operaciones destructivas llevan `destructiveHint` para que el cliente pida confirmación.

## Notas de diseño

- Reutiliza `TripsService` y valida con los mismos DTO que la API REST; no hay lógica duplicada.
- Cada herramienta comprueba el acceso al viaje (propietario o compañero aceptado) igual que el controlador.
- Código: `src/modules/integrations/mcp/`.
