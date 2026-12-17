# Widget de iPhone con Scriptable: resumen del mes de Finexa

Finexa es una PWA y iOS no permite widgets propios para PWAs, así que el widget se hace con la app gratuita
**Scriptable**. Un script pide el resumen del mes a tu backend y lo dibuja en la pantalla de inicio o de bloqueo.

## Qué muestra
- **Pequeño**: ahorro del mes, % de ingresos ahorrado, ingresos, gastos y resultado de inversiones.
- **Mediano**: ahorro, ingresos, gastos, comparación con el mes anterior, patrimonio y su variación, y el resultado de inversiones del mes.
- **Grande**: ahorro, ingresos, gastos, patrimonio, resultado de inversiones, gráfica de gasto por día y las 4 categorías principales.
- **Pantalla de bloqueo**: rectángulo (ahorro y gastos), línea (ahorro) y círculo (% de ahorro).
- Si no hay conexión enseña la última respuesta guardada, con su antigüedad.

El «resultado de inversiones» es el mismo de *Patrimonio neto*: ganancia o pérdida de mercado del mes, sin contar lo que
aportas o retiras. Si no tienes inversiones, esa línea no aparece.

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
