// Finexa · Inversiones — widget para la app Scriptable (iPhone).
// Variables: icon-color: blue; icon-glyph: chart-line;
//
// Muestra: valor de la cartera y, de cada activo de inversión, su resultado del mes y el del último día valorado.
// Tamaños: pequeño (total), mediano (mapa de calor de hasta 6 activos), grande (cuadrícula de hasta 8 activos) y pantalla de bloqueo.
// Usa el MISMO token que el widget "Finexa mes": si ya lo guardaste, no tienes que volver a escribirlo.
// El token NO está en el código: se guarda en el llavero de iOS. Instrucciones en docs/scriptable/README.md.

const BASE_URL = "https://finexabackendd-production.up.railway.app";
const OPEN_URL = "https://finexa-frontend.vercel.app"; // lo que abre el widget al tocarlo
const TOKEN_KEY = "finexa_widget_token"; // el mismo que "Finexa mes"
const CACHE_FILE = "finexa-inversiones-cache.json";
const REFRESH_MINUTES = 30;

// ── Paleta (la de la app, sobre el azul de marca) ───────────────────────────
const white = (a = 1) => new Color("#FFFFFF", a);
const C = {
  text: white(),
  soft: white(0.74),
  faint: white(0.5),
  card: white(0.13),
  good: new Color("#4ADE80"),
  bad: new Color("#FF8A8A"),
  accent: new Color("#F2C94C"),
};
const plColor = (n) => (n == null ? C.faint : n >= 0 ? C.good : C.bad);

function brandBackground(w) {
  const g = new LinearGradient();
  g.colors = [new Color("#0B47D6"), new Color("#00268A")];
  g.locations = [0, 1];
  g.startPoint = new Point(0, 0);
  g.endPoint = new Point(1, 1);
  w.backgroundGradient = g;
}

// ── Formato ─────────────────────────────────────────────────────────────────
const group = (n) => String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
const money = (n, cur = "EUR") => {
  const v = Number(n || 0);
  const body = cur === "EUR" ? `${group(v)} €` : Math.abs(v).toLocaleString("es-ES", { style: "currency", currency: cur, maximumFractionDigits: 0 });
  return (v < 0 && Math.round(v) !== 0 ? "−" : "") + body;
};
const signed = (n, cur) => (Math.round(Number(n || 0)) > 0 ? "+" : "") + money(n, cur);
const pct = (n, dec = 1) => {
  if (n == null) return "";
  const s = Math.abs(Number(n)).toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  return (n > 0 ? "+" : n < 0 ? "−" : "") + s + "%";
};
const ageText = (iso) => {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return min < 2 ? "ahora" : min < 90 ? `hace ${min} min` : `hace ${Math.round(min / 60)} h`;
};
// "Hoy" si la última valoración es de hoy; si no, "Ayer" (los fondos publican su precio a la mañana siguiente).
const dayLabel = (dateStr) => {
  const t = new Date();
  const today = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  return dateStr === today ? "Hoy" : "Ayer";
};

// ── Token y datos ───────────────────────────────────────────────────────────
const fm = FileManager.local();
const cachePath = fm.joinPath(fm.documentsDirectory(), CACHE_FILE);

async function askToken() {
  const a = new Alert();
  a.title = "Token del widget";
  a.message = "Pega el token de FINEXA_WIDGET_TOKEN. Se guarda en el llavero de tu iPhone.";
  a.addSecureTextField("Token", "");
  a.addAction("Guardar");
  a.addCancelAction("Cancelar");
  if ((await a.presentAlert()) === -1) return null;
  const t = a.textFieldValue(0).trim();
  if (t) Keychain.set(TOKEN_KEY, t);
  return t || null;
}

// Devuelve { data, savedAt, stale, error }. Si falla la red usa la última respuesta guardada.
async function loadData() {
  const token = Keychain.contains(TOKEN_KEY) ? Keychain.get(TOKEN_KEY) : null;
  let cached = null;
  try {
    if (fm.fileExists(cachePath)) cached = JSON.parse(fm.readString(cachePath));
  } catch (e) {}
  if (!token) return { error: "Falta el token", cached };
  try {
    const req = new Request(`${BASE_URL}/integrations/widget/investments`);
    req.headers = { Authorization: `Bearer ${token}` };
    req.timeoutInterval = 15;
    const data = await req.loadJSON();
    const status = req.response ? req.response.statusCode : 0;
    if (status === 401) return { error: "Token incorrecto", cached };
    if (status === 404) return { error: "Servidor sin actualizar", cached };
    if (status !== 200 || !data || !data.total || !Array.isArray(data.assets)) throw new Error("Respuesta inesperada " + status);
    const saved = { savedAt: new Date().toISOString(), data };
    fm.writeString(cachePath, JSON.stringify(saved));
    return { data, savedAt: saved.savedAt, stale: false };
  } catch (e) {
    return cached ? { data: cached.data, savedAt: cached.savedAt, stale: true } : { error: "Sin conexión", cached: null };
  }
}

// ── Piezas de dibujo ────────────────────────────────────────────────────────
function text(parent, str, size, color, weight = "regular", opts = {}) {
  const t = parent.addText(String(str));
  const fonts = { regular: Font.systemFont, medium: Font.mediumSystemFont, semibold: Font.semiboldSystemFont, bold: Font.boldSystemFont };
  t.font = (fonts[weight] || Font.systemFont)(size);
  t.textColor = color;
  t.lineLimit = opts.lines || 1;
  if (opts.minScale) t.minimumScaleFactor = opts.minScale;
  return t;
}

// Etiqueta a la izquierda y valor a la derecha.
function kv(parent, label, value, valueColor, size = 12) {
  const row = parent.addStack();
  row.layoutHorizontally();
  row.centerAlignContent();
  text(row, label, size, C.soft);
  row.addSpacer();
  text(row, value, size, valueColor, "semibold", { minScale: 0.7 });
}

const assetName = (a) => a.abbreviation || a.name;

// Color de fondo de un recuadro según la variación (verde si sube, rojo si baja; más intenso cuanto más se mueve).
function heat(p, scale = 3) {
  if (p == null) return C.card;
  const k = Math.min(Math.abs(p) / scale, 1);
  return new Color(p >= 0 ? "#16A34A" : "#DC2626", 0.3 + 0.45 * k);
}

// Recuadro neutro que indica cuántos activos no caben.
function moreTile(parent, n, width, height) {
  const t = parent.addStack();
  t.layoutVertically();
  t.setPadding(5, 8, 5, 8);
  t.size = new Size(width, height);
  t.cornerRadius = 11;
  t.backgroundColor = C.card;
  t.addSpacer();
  text(t, `+${n} más`, 12, C.soft, "semibold");
  t.addSpacer();
}

// Recuadro de un activo, coloreado según su variación del día. Tres variantes:
//  - "compact" (mediano, 4-6 activos): nombre, variación del día y la del mes.
//  - "tall" (mediano, hasta 3 activos): lo mismo, con cifras grandes.
//  - "full" (grande): nombre y valor, el resultado del MES en grande (€ y %), el del día debajo en pequeño, y una barra con su
//    peso en la cartera. El color sigue al resultado del mes.
// ctx: { dLabel: "ayer"|"hoy", cur, totalValue }
function tile(parent, a, width, height, kind, ctx) {
  const t = parent.addStack();
  t.layoutVertically();
  t.setPadding(kind === "full" ? 6 : 4, kind === "full" ? 8 : 7, kind === "full" ? 6 : 4, kind === "full" ? 8 : 7);
  t.size = new Size(width, height);
  t.cornerRadius = kind === "full" ? 13 : 11;
  const dayPct = a.day && a.day.returnPct != null ? a.day.returnPct : null;
  t.backgroundColor = kind === "full" ? heat(a.month.returnPct, 5) : heat(dayPct);
  const dayTxt = dayPct == null ? "—" : pct(dayPct, 2);
  const monthTxt = a.month.returnPct != null ? pct(a.month.returnPct, 1) : "—";
  if (kind === "full") {
    const top = t.addStack();
    top.layoutHorizontally();
    top.centerAlignContent();
    text(top, assetName(a), 11.5, white(0.94), "semibold", { minScale: 0.65 });
    top.addSpacer(4);
    text(top, money(a.value, ctx.cur), 10, white(0.72), "medium", { minScale: 0.7 });
    t.addSpacer();
    const mon = t.addStack();
    mon.layoutHorizontally();
    mon.bottomAlignContent();
    text(mon, signed(a.month.profit, ctx.cur), 16, C.text, "bold", { minScale: 0.6 });
    mon.addSpacer(5);
    text(mon, monthTxt, 10.5, white(0.88), "semibold", { minScale: 0.7 });
    mon.addSpacer(3);
    text(mon, "mes", 8.5, white(0.66), "medium");
    text(t, a.day ? `${ctx.dLabel} ${signed(a.day.profit, ctx.cur)} · ${dayTxt}` : `${ctx.dLabel}: sin dato`, 9.5, white(0.84), "medium", { minScale: 0.65 });
    t.addSpacer();
    // Peso del activo en la cartera (la barra va abajo)
    const barW = width - 16;
    const track = t.addStack();
    track.layoutHorizontally();
    track.size = new Size(barW, 3);
    track.cornerRadius = 1.5;
    track.backgroundColor = white(0.2);
    const share = ctx.totalValue > 0 ? Math.min(Math.max(a.value / ctx.totalValue, 0), 1) : 0;
    const fill = track.addStack();
    fill.size = new Size(Math.max(3, share * barW), 3);
    fill.cornerRadius = 1.5;
    fill.backgroundColor = white(0.7);
  } else if (kind === "tall") {
    text(t, assetName(a), 12, white(0.9), "semibold", { minScale: 0.7 });
    t.addSpacer();
    text(t, dayTxt, 20, C.text, "bold", { minScale: 0.6 });
    text(t, ctx.dLabel, 9, white(0.7));
    t.addSpacer(5);
    text(t, `${monthTxt} mes`, 12, white(0.9), "semibold", { minScale: 0.7 });
  } else {
    text(t, assetName(a), 10.5, white(0.92), "semibold", { minScale: 0.65 });
    const r = t.addStack();
    r.layoutHorizontally();
    r.bottomAlignContent();
    text(r, dayTxt, 14, C.text, "bold", { minScale: 0.6 });
    r.addSpacer(3);
    text(r, ctx.dLabel, 8.5, white(0.72), "medium");
    text(t, `mes ${monthTxt}`, 9, white(0.8), "medium", { minScale: 0.7 });
  }
}

// Filas de recuadros centradas; la última fila se rellena con huecos para que quede alineada a la izquierda.
function tileRows(parent, list, perRow, tw, th, gap, kind, ctx) {
  for (let i = 0; i < list.length; i += perRow) {
    const r = parent.addStack();
    r.layoutHorizontally();
    r.addSpacer();
    const chunk = list.slice(i, i + perRow);
    chunk.forEach((x, k) => {
      if (k > 0) r.addSpacer(gap);
      if (x.more) moreTile(r, x.more, tw, th);
      else tile(r, x, tw, th, kind, ctx);
    });
    for (let k = chunk.length; list.length > perRow && k < perRow; k++) {
      r.addSpacer(gap);
      r.addStack().size = new Size(tw, th); // hueco: mantiene alineada la última fila
    }
    r.addSpacer();
    if (i + perRow < list.length) parent.addSpacer(gap);
  }
}

// Cabecera común del mediano y el grande: valor de la cartera y, a la derecha, resultado del mes y del día.
function portfolioHeader(w, c, big) {
  if (big) {
    const top = w.addStack();
    top.layoutHorizontally();
    top.centerAlignContent();
    text(top, "INVERSIONES", 11, C.soft, "semibold");
    top.addSpacer();
    text(top, c.footer, 9, C.faint);
    w.addSpacer(2);
  }
  const head = w.addStack();
  head.layoutHorizontally();
  head.centerAlignContent();
  const hl = head.addStack();
  hl.layoutVertically();
  if (!big) text(hl, "INVERSIONES", 9, C.soft, "semibold");
  text(hl, money(c.total.value, c.cur), big ? 30 : 22, C.text, "bold", { minScale: 0.6 });
  head.addSpacer();
  const hr = head.addStack();
  hr.layoutVertically();
  hr.spacing = 3;
  [["Mes", c.monthT, 1], [c.dLabel, c.dayT, 2]].forEach(([label, t, dec]) => {
    const row = hr.addStack();
    row.layoutHorizontally();
    row.centerAlignContent();
    row.addSpacer();
    text(row, label, big ? 12 : 11, C.soft);
    row.addSpacer(6);
    text(row, t ? `${signed(t.profit, c.cur)} · ${pct(t.returnPct, dec)}` : "—", big ? 13 : 12, plColor(t && t.profit), "semibold", { minScale: 0.7 });
  });
}

// ── Widgets ─────────────────────────────────────────────────────────────────
function messageWidget(msg) {
  const w = new ListWidget();
  brandBackground(w);
  w.url = OPEN_URL;
  text(w, "Finexa · Inversiones", 13, C.soft, "semibold");
  w.addSpacer(4);
  text(w, msg, 15, C.text, "bold", { lines: 3 });
  w.addSpacer(4);
  const needsSetup = /token/i.test(msg);
  text(w, needsSetup ? "Abre el script en Scriptable para configurarlo." : "Se actualizará cuando haya conexión.", 11, C.soft, "regular", { lines: 3 });
  return w;
}

function buildWidget(res, family) {
  if (!res.data) return messageWidget(res.error || "No hay datos");
  const d = res.data;
  const cur = d.currency || "EUR";
  const total = d.total;
  const monthT = total.month; // { profit, returnPct } | null
  const dayT = total.day; // { profit, returnPct, date } | null
  const dLabel = dayT && dayT.date ? dayLabel(dayT.date) : "Hoy";
  const assets = d.assets || [];
  const footer = res.stale ? `Sin conexión · ${ageText(res.savedAt)}` : ageText(res.savedAt);

  const w = new ListWidget();
  w.url = OPEN_URL;
  w.refreshAfterDate = new Date(Date.now() + REFRESH_MINUTES * 60000);

  // Pantalla de bloqueo: iOS quita los colores, solo texto corto.
  if (family === "accessoryInline") {
    w.addText(`Inversión mes: ${monthT ? signed(monthT.profit, cur) : "—"}`);
    return w;
  }
  if (family === "accessoryCircular") {
    text(w, monthT && monthT.returnPct != null ? pct(monthT.returnPct, 1) : "—", 15, C.text, "bold", { minScale: 0.6 });
    text(w, "mes", 9, C.soft);
    return w;
  }
  if (family === "accessoryRectangular") {
    text(w, "Inversiones", 12, C.text, "semibold");
    text(w, `Mes ${monthT ? signed(monthT.profit, cur) : "—"}`, 14, C.text, "bold", { minScale: 0.7 });
    text(w, `${dLabel} ${dayT ? signed(dayT.profit, cur) : "—"}`, 12, C.soft, "regular", { minScale: 0.7 });
    return w;
  }

  brandBackground(w);

  if (!assets.length) {
    w.setPadding(14, 14, 12, 14);
    text(w, "INVERSIONES", 11, C.soft, "semibold");
    w.addSpacer(6);
    text(w, "Aún no tienes inversiones activas.", 14, C.text, "bold", { lines: 3 });
    return w;
  }

  // ── Pequeño: valor y resultado del mes y del día de toda la cartera ──
  if (family === "small") {
    w.setPadding(13, 14, 12, 14);
    text(w, "INVERSIONES", 11, C.soft, "semibold");
    w.addSpacer(3);
    text(w, "Valor de la cartera", 10, C.faint);
    text(w, money(total.value, cur), 26, C.text, "bold", { minScale: 0.6 });
    w.addSpacer();
    kv(w, "Mes", monthT ? signed(monthT.profit, cur) : "—", plColor(monthT && monthT.profit), 12);
    w.addSpacer(1);
    text(w, monthT && monthT.returnPct != null ? `${pct(monthT.returnPct, 1)} este mes` : " ", 10, plColor(monthT && monthT.profit), "medium", { minScale: 0.7 });
    w.addSpacer(4);
    kv(w, dLabel, dayT ? signed(dayT.profit, cur) : "—", plColor(dayT && dayT.profit), 12);
    w.addSpacer(1);
    text(w, dayT && dayT.returnPct != null ? `${pct(dayT.returnPct, 2)} ${dLabel === "Hoy" ? "hoy" : "ayer"}` : " ", 10, plColor(dayT && dayT.profit), "medium", { minScale: 0.7 });
    return w;
  }

  // ── Mediano: valor y totales arriba, y un "mapa de calor" con un recuadro por activo ──
  const hdr = { total, monthT, dayT, dLabel, cur, footer };
  const ctx = { dLabel: dLabel.toLowerCase(), cur, totalValue: Number(total.value) || 0 };
  const gap = 6;
  const full = 312; // ancho conservador (cabe en todos los iPhone recientes); las filas van centradas
  if (family === "medium") {
    w.setPadding(11, 12, 10, 12);
    portfolioHeader(w, hdr, false);
    w.addSpacer(6);
    if (assets.length <= 3) {
      // Pocos activos: recuadros altos en una sola fila.
      const tw = Math.min((full - gap * (assets.length - 1)) / assets.length, 160);
      tileRows(w, assets, 3, tw, 72, gap, "tall", ctx);
    } else {
      // Dos filas de 3; si hay más de 6, el sexto recuadro dice cuántos faltan.
      const list = assets.length > 6 ? [...assets.slice(0, 5), { more: assets.length - 5 }] : assets;
      tileRows(w, list, 3, (full - gap * 2) / 3, 46, gap, "compact", ctx);
    }
    return w;
  }

  // ── Grande: la misma cabecera y una cuadrícula de 2 columnas con hasta 8 activos (valor, día, mes y peso) ──
  w.setPadding(12, 14, 12, 14);
  portfolioHeader(w, hdr, true);
  w.addSpacer(8);
  const list = assets.length > 8 ? [...assets.slice(0, 7), { more: assets.length - 7 }] : assets;
  const rows = Math.ceil(list.length / 2);
  const th = Math.max(62, Math.min(84, Math.floor((262 - (rows - 1) * gap) / rows)));
  tileRows(w, list, 2, (full - gap) / 2, th, gap, "full", ctx);
  return w;
}

// ── Arranque ────────────────────────────────────────────────────────────────
if (config.runsInWidget) {
  const res = await loadData();
  Script.setWidget(buildWidget(res, config.widgetFamily || "medium"));
} else {
  // Dentro de Scriptable: configura el token y enseña una vista previa.
  let token = Keychain.contains(TOKEN_KEY) ? Keychain.get(TOKEN_KEY) : null;
  const menu = new Alert();
  menu.title = "Finexa · Inversiones";
  menu.addAction("Vista previa pequeña");
  menu.addAction("Vista previa mediana");
  menu.addAction("Vista previa grande");
  menu.addAction(token ? "Cambiar token" : "Guardar token");
  menu.addCancelAction("Cerrar");
  const choice = await menu.presentSheet();
  if (choice === 3) {
    await askToken();
  } else if (choice >= 0) {
    if (!token) token = await askToken();
    const res = await loadData();
    const family = ["small", "medium", "large"][choice];
    const w = buildWidget(res, family);
    if (family === "small") await w.presentSmall();
    else if (family === "medium") await w.presentMedium();
    else await w.presentLarge();
  }
}
Script.complete();
