# Widget de iPhone con Scriptable: resumen del mes de Finexa

Finexa es una PWA y iOS no permite widgets propios para PWAs, así que el widget se hace con la app gratuita
**Scriptable**. Un script pide el resumen del mes a tu backend y lo dibuja en la pantalla de inicio o de bloqueo.

## Qué muestra
Diseño con los colores de Finexa (azul de marca, verde y rojo de dinero, amarillo de acento).
- **Pequeño**: ahorro del mes, % de ingresos ahorrado y el resultado de inversiones del mes y del día.
- **Mediano**: ahorro, ingresos, gastos y comparación con el mes anterior, y tres tarjetas: patrimonio (con su variación del
  mes), inversión del mes e inversión de hoy.
- **Grande**: lo anterior con el porcentaje de cada tarjeta, gráfica de gasto por día y las 3 categorías principales.
- **Pantalla de bloqueo**: rectángulo (ahorro e inversión), línea (ahorro) y círculo (% de ahorro).
- Si no hay conexión enseña la última respuesta guardada, con su antigüedad.

El «resultado de inversiones» del mes es el de *Patrimonio neto* (ganancia o pérdida de mercado, sin aportaciones ni retiradas).
El de **hoy** es la columna «HOY» de Inversiones: la variación de la última valoración de cada activo. Los fondos publican su
precio a la mañana siguiente, así que, si la última valoración es de ayer, el widget dice «ayer». Si no hay inversiones, esas
líneas no aparecen.

## 1. Servidor (una vez)
El punto de acceso es `GET /integrations/widget/month` (solo lectura, solo ese resumen). Está **desactivado** hasta que
exista el token. En Railway, servicio del backend, variables:

| Variable | Valor |
|---|---|
| `FINEXA_WIDGET_TOKEN` | token secreto de al menos 32 caracteres (`openssl rand -hex 32`) |
| `FINEXA_WIDGET_USER_EMAIL` | opcional: email de tu cuenta. Si falta, usa `FINEXA_MCP_USER_EMAIL` |

El token es distinto del de miVida y del del MCP, y solo sirve para este resumen. Para rotarlo, cambia la variable y vuelve a
pegar el token en el móvil.

Prueba: `curl -H "Authorization: Bearer <token>" https://finexabackendd-production.up.railway.app/integrations/widget/month`

## 2. iPhone
1. Instala **Scriptable** (App Store, gratis).
2. En Scriptable: **+** → pega el contenido de `finexa-mes.js` → ponle nombre «Finexa mes».
3. Ejecútalo (▶). Elige **Guardar token** y pega el token. Se guarda en el llavero de iOS, no en el script.
4. Vuelve a ejecutarlo y elige una vista previa para comprobar que carga.
5. Pantalla de inicio: mantén pulsado → **+** → Scriptable → elige el tamaño → **Añadir widget**. Mantén pulsado el
   widget → **Editar widget** → *Script*: «Finexa mes». (Para la pantalla de bloqueo: Personalizar → Añadir widgets → Scriptable.)

## Límites
- iOS decide cuándo refrescar el widget (el script lo pide cada 30 min, pero puede tardar más).
- Los datos salen de las mismas reglas que la pantalla de inicio de Finexa (sin transferencias ni movimientos excluidos
  de estadísticas).
- Con la pantalla bloqueada, las cifras se ven. Si no quieres eso, usa solo el widget de inicio.

## Widget "Inversiones" (`finexa-inversiones.js`)

Segundo widget, independiente del de «Finexa mes». Muestra el valor de la cartera y, de cada activo de inversión, su resultado del
**mes** y del **último día valorado** («Hoy» si ya hay valoración de hoy; si no, «Ayer»).

- **Datos:** `GET /integrations/widget/investments` (mismo token `FINEXA_WIDGET_TOKEN`, solo lectura). Devuelve el total (valor, mes y día)
  y hasta 12 activos por valor, en la moneda base, sin movimientos ni aportaciones.
- **Tamaños:** pequeño (total), mediano (total + hasta 4 activos), grande (total + hasta 6 activos) y pantalla de bloqueo.
- **Instalación:** en Scriptable, **+** → pega `finexa-inversiones.js` → ponle de nombre «Finexa inversiones». Usa el mismo token que
  «Finexa mes» (llavero de iOS): si ya lo guardaste, no hace falta repetirlo. Después añade el widget y elígelo en «Editar widget → Script».
- **Actualización:** igual que el otro (iOS decide, ~30 min). Los precios de los fondos se guardan a las 10:00 y a las 18:00, hora de Madrid.

