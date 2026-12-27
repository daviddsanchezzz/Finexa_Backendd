# Bancos en solo lectura

Finexa lee tus cuentas del banco con [Enable Banking](https://enablebanking.com/docs/api/reference/) y **propone** lo que falta por apuntar.
No crea, cambia ni borra movimientos, no toca saldos y no puede ordenar pagos.

- Código: `src/modules/integrations/bank`. Tablas propias: `BankRequest`, `BankConnection`, `BankAccount`, `BankMovement`.
- `bank.security.spec.ts` falla si el módulo escribe en otra tabla o si el cliente acepta una ruta que no sea de lectura.
- Está apagado mientras falte alguna variable.

| Variable | Qué es |
|---|---|
| `ENABLE_BANKING_APP_ID` | Identificador de la aplicación en Enable Banking |
| `ENABLE_BANKING_PRIVATE_KEY` | Clave privada RSA de la aplicación (PEM) |
| `BANK_DATA_KEY` | Opcional. 32 bytes en base64 para cifrar los permisos. Si no está, la clave sale de `ENABLE_BANKING_PRIVATE_KEY` |
| `BANK_USER_EMAILS` | Quién puede usarlo, separados por comas. Si falta, `VIDA_INTEGRATION_USER_EMAIL` |
| `BANK_APP_URL` | Opcional: dirección de la app, para el botón de volver |
| `BANK_REDIRECT_URL` | `https://<finexa>/integrations/bank/callback`, igual que en Enable Banking |

Si cambia `BANK_DATA_KEY` o, sin ella, la clave privada, hay que volver a conectar los bancos.

## Rutas
Para la app, con tu sesión: `GET /bank` estado, `/bank/check` ¿pagos activados?, `/bank/list`, `POST /bank/connect`, `POST /bank/sync`, `GET /bank/proposals`,
`PATCH /bank/proposals/:id` quitar o recuperar, `PATCH /bank/accounts/:id` unir con una cuenta de Finexa, `DELETE /bank/connections/:id`.
Para Vida, con su token: `GET /integrations/vida/bank`, `GET …/proposals` y `PATCH …/proposals/:id`.

Después de cada lectura automática, si parece que falta algo, manda un aviso. Cada movimiento se avisa una vez, y se apaga en Ajustes de notificaciones.
Se lee a las 7:20, 14:20 y 21:20, y a mano como mucho una vez por hora. La primera lectura trae 30 días.
De cada movimiento se guarda fecha, importe y un texto sin números de tarjeta ni de cuenta. Desconectar retira el permiso y borra todo eso.
