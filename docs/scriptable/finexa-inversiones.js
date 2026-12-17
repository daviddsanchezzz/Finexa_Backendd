// Finexa · Inversiones — widget para la app Scriptable (iPhone).
// Variables: icon-color: blue; icon-glyph: chart-line;
//
// Muestra: valor de la cartera y, de cada activo de inversión, su resultado del mes y el del último día valorado.
// Tamaños: pequeño (total), mediano (mapa de calor de hasta 6 activos), grande (total + hasta 6 activos) y pantalla de bloqueo.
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
    if (status === 401 || status === 404) return { error: "Token incorrecto", cached };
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

// Tarjeta: etiqueta, valor y una línea de detalle.
function miniCard(parent, label, value, color, sub, subColor, width) {
  const c = parent.addStack();
  c.layoutVertically();
  c.setPadding(6, 9, 6, 9);
  c.backgroundColor = C.card;
  c.cornerRadius = 12;
  c.size = new Size(width, 0);
  text(c, label, 10, C.soft, "medium", { minScale: 0.8 });
  text(c, value, 16, color, "bold", { minScale: 0.6 });
  text(c, sub || " ", 10, subColor || C.soft, "medium", { minScale: 0.7 });
}

// Celda de tabla alineada a la derecha, con una o dos líneas (importe y porcentaje).
function cell(parent, width, top, topColor, bottom, bottomColor, topSize = 12) {
  const c = parent.addStack();
  c.layoutVertically();
  c.size = new Size(width, 0);
  const l1 = c.addStack();
  l1.layoutHorizontally();
  l1.addSpacer();
  text(l1, top, topSize, topColor, "semibold", { minScale: 0.7 });
  if (bottom != null) {
    const l2 = c.addStack();
    l2.layoutHorizontally();
    l2.addSpacer();
    text(l2, bottom, 9, bottomColor, "medium", { minScale: 0.7 });
  }
}

const assetName = (a) => a.abbreviation || a.name;

// Cabecera de columnas de la tabla.
function columnHeader(parent, cols, dLabel, leftLabel = "ACTIVO") {
  const row = parent.addStack();
  row.layoutHorizontally();
  const name = row.addStack();
  name.layoutHorizontally();
  text(name, leftLabel, 9, C.faint, "semibold");
  row.addSpacer();
  cols.forEach((c) => {
    const s = row.addStack();
    s.size = new Size(c.width, 0);
    s.layoutHorizontally();
    s.addSpacer();
    text(s, c.title === "DIA" ? dLabel.toUpperCase() : c.title, 9, C.faint, "semibold");
  });
}

// Color de fondo de un recuadro según la variación (verde si sube, rojo si baja; más intenso cuanto más se mueve).
function heat(p) {
  if (p == null) return C.card;
  const k = Math.min(Math.abs(p) / 3, 1);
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

// Recuadro de un activo: nombre, variación del día en grande y la del mes. `h` decide si es compacto o alto.
function tile(parent, a, width, height, dLabelTile = "ayer") {
  const t = parent.addStack();
  t.layoutVertically();
  t.setPadding(4, 7, 4, 7);
  t.size = new Size(width, height);
  t.cornerRadius = 11;
  const dayPct = a.day && a.day.returnPct != null ? a.day.returnPct : null;
  t.backgroundColor = heat(dayPct);
  const dayTxt = dayPct == null ? "—" : pct(dayPct, 2);
  const monthTxt = a.month.returnPct != null ? pct(a.month.returnPct, 1) : "—";
  if (height >= 70) {
    text(t, assetName(a), 12, white(0.9), "semibold", { minScale: 0.7 });
    t.addSpacer();
    text(t, dayTxt, 20, C.text, "bold", { minScale: 0.6 });
    text(t, dLabelTile, 9, white(0.7));
    t.addSpacer(5);
    text(t, `${monthTxt} mes`, 12, white(0.9), "semibold", { minScale: 0.7 });
  } else {
    text(t, assetName(a), 10.5, white(0.92), "semibold", { minScale: 0.65 });
    const r = t.addStack();
    r.layoutHorizontally();
    r.bottomAlignContent();
    text(r, dayTxt, 14, C.text, "bold", { minScale: 0.6 });
    r.addSpacer(3);
    text(r, dLabelTile, 8.5, white(0.72), "medium");
    text(t, `mes ${monthTxt}`, 9, white(0.8), "medium", { minScale: 0.7 });
  }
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
  if (family === "medium") {
    w.setPadding(11, 12, 10, 12);
    const head = w.addStack();
    head.layoutHorizontally();
    head.centerAlignContent();
    const hl = head.addStack();
    hl.layoutVertically();
    text(hl, "INVERSIONES", 9, C.soft, "semibold");
    text(hl, money(total.value, cur), 22, C.text, "bold", { minScale: 0.6 });
    head.addSpacer();
    const hr = head.addStack();
    hr.layoutVertically();
    hr.spacing = 3;
    [["Mes", monthT, 1], [dLabel, dayT, 2]].forEach(([label, t, dec]) => {
      const row = hr.addStack();
      row.layoutHorizontally();
      row.centerAlignContent();
      row.addSpacer();
      text(row, label, 11, C.soft);
      row.addSpacer(6);
      text(row, t ? `${signed(t.profit, cur)} · ${pct(t.returnPct, dec)}` : "—", 12, plColor(t && t.profit), "semibold", { minScale: 0.7 });
    });
    w.addSpacer(6);

    const gap = 6;
    const full = 312; // ancho conservador del mediano (cabe en todos los iPhone recientes); las filas van centradas
    const rowsOf = (list, perRow, tw, th) => {
      for (let i = 0; i < list.length; i += perRow) {
        const r = w.addStack();
        r.layoutHorizontally();
        r.spacing = gap;
        r.addSpacer();
        const chunk = list.slice(i, i + perRow);
        chunk.forEach((x) => (x.more ? moreTile(r, x.more, tw, th) : tile(r, x, tw, th, dLabel.toLowerCase())));
        if (list.length > perRow) for (let k = chunk.length; k < perRow; k++) r.addStack().size = new Size(tw, th); // hueco: mantiene alineada la última fila
        r.addSpacer();
        if (i + perRow < list.length) w.addSpacer(gap);
      }
    };
    if (assets.length <= 3) {
      // Pocos activos: recuadros altos en una sola fila.
      const tw = (full - gap * (assets.length - 1)) / assets.length;
      rowsOf(assets, 3, Math.min(tw, 160), 72);
    } else {
      // Dos filas de 3; si hay más de 6, el sexto recuadro dice cuántos faltan.
      const list = assets.length > 6 ? [...assets.slice(0, 5), { more: assets.length - 5 }] : assets;
      rowsOf(list, 3, (full - gap * 2) / 3, 46);
    }
    return w;
  }

  // ── Grande: valor, tarjetas de mes y día, y hasta 6 activos con valor, mes y día ──
  w.setPadding(14, 14, 12, 14);
  const inner = 314;
  const top = w.addStack();
  top.layoutHorizontally();
  top.centerAlignContent();
  text(top, "INVERSIONES", 12, C.soft, "semibold");
  top.addSpacer();
  text(top, footer, 9, C.faint);
  w.addSpacer(3);
  text(w, "Valor de la cartera", 10, C.faint);
  text(w, money(total.value, cur), 34, C.text, "bold", { minScale: 0.6 });
  w.addSpacer(8);
  const cards = w.addStack();
  cards.layoutHorizontally();
  cards.spacing = 8;
  const half = (inner - 8) / 2;
  miniCard(cards, "Este mes", monthT ? signed(monthT.profit, cur) : "—", plColor(monthT && monthT.profit), monthT && monthT.returnPct != null ? pct(monthT.returnPct, 1) : "", plColor(monthT && monthT.profit), half);
  miniCard(cards, dLabel === "Hoy" ? "Hoy" : "Ayer", dayT ? signed(dayT.profit, cur) : "—", plColor(dayT && dayT.profit), dayT && dayT.returnPct != null ? pct(dayT.returnPct, 2) : "sin dato", plColor(dayT && dayT.profit), half);
  w.addSpacer(10);
  const cols = [{ title: "VALOR", width: 64 }, { title: "MES", width: 78 }, { title: "DIA", width: 70 }];
  columnHeader(w, cols, dLabel);
  w.addSpacer(4);
  const shown = assets.length > 6 ? assets.slice(0, 5) : assets;
  shown.forEach((a, i) => {
    const r = w.addStack();
    r.layoutHorizontally();
    r.centerAlignContent();
    text(r, assetName(a), 12, C.text, "medium", { minScale: 0.7 });
    r.addSpacer();
    cell(r, 64, money(a.value, cur), C.soft, null, C.faint, 11);
    cell(r, 78, signed(a.month.profit, cur), plColor(a.month.profit), a.month.returnPct != null ? pct(a.month.returnPct, 1) : " ", plColor(a.month.profit));
    cell(r, 70, a.day ? signed(a.day.profit, cur) : "—", plColor(a.day && a.day.profit), a.day && a.day.returnPct != null ? pct(a.day.returnPct, 2) : " ", plColor(a.day && a.day.profit));
    if (i < shown.length - 1) w.addSpacer(4);
  });
  if (assets.length > shown.length) {
    w.addSpacer(3);
    text(w, `+${assets.length - shown.length} más`, 10, C.faint);
  }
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
