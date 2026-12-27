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
| `BANK_DATA_KEY` | 32 bytes en base64, para cifrar los permisos: `openssl rand -base64 32` |
| `BANK_REDIRECT_URL` | `https://<finexa>/integrations/bank/callback`, igual que en Enable Banking |

Si se pierde o cambia `BANK_DATA_KEY`, hay que volver a conectar los bancos.

## Rutas (con el token de Vida)
`GET /integrations/vida/bank` estado · `GET …/check` ¿pagos activados? · `GET …/list` bancos · `POST …/connect` · `POST …/sync` ·
`GET …/proposals` · `PATCH …/proposals/:id` quitar o recuperar · `PATCH …/accounts/:id` unir con una cuenta de Finexa · `DELETE …/connections/:id`.

Se lee a las 7:20, 14:20 y 21:20, y a mano como mucho una vez por hora. La primera lectura trae 30 días.
De cada movimiento se guarda fecha, importe y un texto sin números de tarjeta ni de cuenta. Desconectar retira el permiso y borra todo eso.
