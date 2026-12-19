// Finexa · Resumen del mes — widget para la app Scriptable (iPhone).
// Variables: icon-color: blue; icon-glyph: chart-pie;
//
// Muestra: ahorro del mes, ingresos y gastos, patrimonio y el resultado de inversiones del mes y del día.
// Tamaños: pequeño, mediano, grande y pantalla de bloqueo (rectángulo, línea y círculo).
// Colores de Finexa: azul de marca (#003cc5), verde y rojo de dinero, amarillo de acento.
// El token NO está en el código: la primera vez que lo ejecutas dentro de Scriptable te lo pide y lo guarda en el
// llavero de iOS. Instrucciones en docs/scriptable/README.md.

const BASE_URL = "https://finexabackendd-production.up.railway.app";
const OPEN_URL = "https://finexa-frontend.vercel.app"; // lo que abre el widget al tocarlo
const TOKEN_KEY = "finexa_widget_token";
const CACHE_FILE = "finexa-mes-cache.json";
const REFRESH_MINUTES = 60;

// ── Paleta (la de la app, sobre el azul de marca) ───────────────────────────
const white = (a = 1) => new Color("#FFFFFF", a);
const C = {
  text: white(),
  soft: white(0.74),
  faint: white(0.5),
  card: white(0.13),
  track: white(0.16),
  good: new Color("#4ADE80"), // verde de dinero, aclarado para leerse sobre el azul
  bad: new Color("#FF8A8A"), // rojo de dinero, aclarado
  accent: new Color("#F2C94C"), // amarillo de acento de Finexa
};
const CAT_COLORS = ["#60A5FA", "#4ADE80", "#C084FC", "#F2C94C"]; // azul, verde, morado, amarillo (paleta de la app)
const plColor = (n) => (n >= 0 ? C.good : C.bad);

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
  const s = Math.abs(Number(n)).toLocaleString("es-ES", { maximumFractionDigits: dec });
  return (n > 0 ? "+" : n < 0 ? "−" : "") + s + "%";
};
const monthName = (ym) => {
  const s = new Date(ym + "-01T12:00:00").toLocaleDateString("es-ES", { month: "long" });
  return s.charAt(0).toUpperCase() + s.slice(1);
};
// Hora absoluta de la última carga: un widget de iOS es una imagen congelada, y un texto
// relativo ("ahora") se queda fijo aunque la imagen tenga horas. Con la hora se ve si está al día.
const ageText = (iso) => {
  const t = new Date(iso);
  const hm = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
  const n = new Date();
  if (t.toDateString() === n.toDateString()) return `act. ${hm}`;
  const mon = t.toLocaleDateString("es-ES", { month: "short" }).replace(".", "");
  return `act. ${t.getDate()} ${mon} ${hm}`;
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
    const req = new Request(`${BASE_URL}/integrations/widget/month`);
    req.headers = { Authorization: `Bearer ${token}` };
    req.timeoutInterval = 15;
    const data = await req.loadJSON();
    const status = req.response ? req.response.statusCode : 0;
    if (status === 401 || status === 404) return { error: "Token incorrecto", cached };
    if (status !== 200 || !data || data.income === undefined) throw new Error("Respuesta inesperada " + status);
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
  const fonts = { regular: Font.systemFont, medium: Font.mediumSystemFont, semibold: Font.semiboldSystemFont, bold: Font.boldSystemFont, rounded: Font.boldRoundedSystemFont };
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

// Pastilla translúcida con un texto corto (p. ej. "30% de tus ingresos").
function pill(parent, str, color = C.text) {
  const p = parent.addStack();
  p.setPadding(2, 7, 2, 7);
  p.backgroundColor = C.card;
  p.cornerRadius = 8;
  text(p, str, 10, color, "semibold", { minScale: 0.8 });
}

// Tarjeta pequeña: etiqueta, valor y (opcional) una línea de detalle.
function miniCard(parent, label, value, color, sub, subColor, width) {
  const c = parent.addStack();
  c.layoutVertically();
  c.setPadding(6, 9, 6, 9);
  c.backgroundColor = C.card;
  c.cornerRadius = 12;
  c.size = new Size(width, 0);
  text(c, label, 10, C.soft, "medium", { minScale: 0.8 });
  text(c, value, 15, color, "bold", { minScale: 0.6 });
  if (sub) text(c, sub, 10, subColor || C.soft, "medium", { minScale: 0.7 });
}

function dailyChart(values, width, height, todayIdx) {
  // Si un solo día se dispara (p. ej. una compra grande el día 1), esa barra se recorta para que el resto se lea.
  const sorted = [...values].sort((a, b) => b - a);
  const max = Math.max(sorted[0] > 2.5 * (sorted[1] || 0) && sorted[1] > 0 ? sorted[1] * 1.3 : sorted[0], 1);
  const dc = new DrawContext();
  dc.size = new Size(width, height);
  dc.opaque = false;
  dc.respectScreenScale = true;
  const n = values.length;
  const gap = 2;
  const barW = Math.max(2, (width - gap * (n - 1)) / n);
  values.forEach((v, i) => {
    const h = Math.max(v > 0 ? 3 : 1.5, Math.min(v / max, 1) * height);
    dc.setFillColor(i === todayIdx ? C.accent : i > todayIdx ? white(0.18) : white(0.85));
    dc.fillRect(new Rect(i * (barW + gap), height - h, barW, h));
  });
  return dc.getImage();
}

function categoryRows(parent, cats, cur, rowWidth, max = 3) {
  const top = cats.slice(0, max);
  const maxAmount = Math.max(...top.map((c) => c.amount), 1);
  top.forEach((c, i) => {
    const row = parent.addStack();
    row.layoutVertically();
    row.spacing = 2;
    const head = row.addStack();
    head.layoutHorizontally();
    text(head, `${c.emoji || "•"} ${c.name}`, 12, C.text, "medium", { minScale: 0.7 });
    head.addSpacer();
    text(head, money(c.amount, cur), 12, C.soft, "semibold");
    const track = row.addStack();
    track.size = new Size(rowWidth, 5);
    track.backgroundColor = C.track;
    track.cornerRadius = 2.5;
    track.layoutHorizontally();
    const bar = track.addStack();
    bar.size = new Size(Math.max(4, (c.amount / maxAmount) * rowWidth), 5);
    bar.backgroundColor = new Color(CAT_COLORS[i % CAT_COLORS.length]);
    bar.cornerRadius = 2.5;
    if (i < top.length - 1) parent.addSpacer(6);
  });
}

// ── Widgets ─────────────────────────────────────────────────────────────────
function messageWidget(msg) {
  const w = new ListWidget();
  brandBackground(w);
  w.url = OPEN_URL;
  text(w, "Finexa", 13, C.soft, "semibold");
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
  const month = monthName(d.month);
  const inv = d.investmentResult; // null si no hay inversiones
  const day = inv && inv.day; // variación del último día valorado; null si no hay dato
  const dLabel = day ? dayLabel(day.date) : "Hoy";
  const savingsColor = d.savings >= 0 ? C.text : C.bad;
  const footer = res.stale ? `Sin conexión · ${ageText(res.savedAt)}` : ageText(res.savedAt);

  const w = new ListWidget();
  w.url = OPEN_URL;
  w.refreshAfterDate = new Date(Date.now() + REFRESH_MINUTES * 60000);

  // Pantalla de bloqueo: iOS quita los colores, solo texto corto.
  if (family === "accessoryInline") {
    w.addText(`Ahorro ${month.slice(0, 3)}: ${signed(d.savings, cur)}`);
    return w;
  }
  if (family === "accessoryCircular") {
    text(w, `${Math.round(d.savingsRate)}%`, 18, C.text, "bold");
    text(w, "ahorro", 9, C.soft);
    return w;
  }
  if (family === "accessoryRectangular") {
    text(w, `Ahorro de ${month.toLowerCase()}`, 12, C.text, "semibold");
    text(w, signed(d.savings, cur), 17, C.text, "bold", { minScale: 0.7 });
    text(w, inv ? `Inversión ${signed(inv.profit, cur)}` : `Gastos ${money(d.expenses, cur)}`, 12, C.soft);
    return w;
  }

  brandBackground(w);

  // ── Pequeño: ahorro, ingresos, gastos y rentabilidad de inversiones del mes ──
  if (family === "small") {
    w.setPadding(13, 14, 12, 14);
    text(w, month.toUpperCase(), 11, C.soft, "semibold");
    w.addSpacer(3);
    text(w, "Ahorro del mes", 10, C.faint);
    text(w, signed(d.savings, cur), 30, savingsColor, "bold", { minScale: 0.6 });
    w.addSpacer(3);
    pill(w, `${Math.round(d.savingsRate)}% de tus ingresos`);
    w.addSpacer();
    kv(w, "Ingresos", money(d.income, cur), C.text, 11);
    w.addSpacer(2);
    kv(w, "Gastos", money(d.expenses, cur), C.text, 11);
    if (inv) {
      w.addSpacer(2);
      kv(w, "Rentabilidad", signed(inv.profit, cur), plColor(inv.profit), 11);
    }
    return w;
  }

  // ── Mediano: ahorro + ingresos/gastos, y tres tarjetas abajo ──
  if (family === "medium") {
    w.setPadding(12, 14, 12, 14);
    const top = w.addStack();
    top.layoutHorizontally();
    top.centerAlignContent();
    text(top, `AHORRO · ${month.toUpperCase()}`, 11, C.soft, "semibold");
    top.addSpacer();
    text(top, footer, 9, C.faint);
    w.addSpacer(3);
    const row = w.addStack();
    row.layoutHorizontally();
    const left = row.addStack();
    left.layoutVertically();
    text(left, signed(d.savings, cur), 32, savingsColor, "bold", { minScale: 0.6 });
    left.addSpacer(2);
    pill(left, `${Math.round(d.savingsRate)}% de tus ingresos`);
    row.addSpacer();
    const right = row.addStack();
    right.layoutVertically();
    right.spacing = 3;
    right.size = new Size(124, 0);
    kv(right, "Ingresos", money(d.income, cur), C.text);
    kv(right, "Gastos", money(d.expenses, cur), C.text);
    if (d.expensesPct != null) kv(right, "vs mes ant.", pct(d.expensesPct), d.expensesPct <= 0 ? C.good : C.bad, 11);
    w.addSpacer();
    const cards = w.addStack();
    cards.layoutHorizontally();
    cards.spacing = 8;
    miniCard(cards, "Patrimonio", money(d.netWorth.total, cur), C.text, d.netWorth.monthDelta != null ? signed(d.netWorth.monthDelta, cur) + " mes" : "", plColor(d.netWorth.monthDelta || 0), 98);
    if (inv) {
      miniCard(cards, "Inversión mes", signed(inv.profit, cur), plColor(inv.profit), pct(inv.returnPct), plColor(inv.profit), 98);
      miniCard(cards, `Inversión ${dLabel.toLowerCase()}`, day ? signed(day.profit, cur) : "—", day ? plColor(day.profit) : C.faint, day ? pct(day.returnPct, 2) : "sin dato", day ? plColor(day.profit) : C.faint, 98);
    }
    return w;
  }

  // ── Grande: todo lo anterior + gasto por día y categorías ──
  w.setPadding(14, 14, 12, 14);
  const inner = 314; // ancho útil (342 - márgenes)
  const top = w.addStack();
  top.layoutHorizontally();
  top.centerAlignContent();
  text(top, month.toUpperCase(), 12, C.soft, "semibold");
  top.addSpacer();
  text(top, footer, 9, C.faint);
  w.addSpacer(4);
  const hero = w.addStack();
  hero.layoutHorizontally();
  hero.bottomAlignContent();
  const big = hero.addStack();
  big.layoutVertically();
  text(big, "Ahorro del mes", 10, C.faint);
  text(big, signed(d.savings, cur), 36, savingsColor, "bold", { minScale: 0.6 });
  big.addSpacer(2);
  pill(big, `${Math.round(d.savingsRate)}% de tus ingresos`);
  hero.addSpacer();
  const side = hero.addStack();
  side.layoutVertically();
  side.spacing = 3;
  side.size = new Size(130, 0);
  kv(side, "Ingresos", money(d.income, cur), C.text);
  kv(side, "Gastos", money(d.expenses, cur), C.text);
  if (d.expensesPct != null) kv(side, "vs mes ant.", pct(d.expensesPct), d.expensesPct <= 0 ? C.good : C.bad, 11);
  w.addSpacer(10);
  const cards = w.addStack();
  cards.layoutHorizontally();
  cards.spacing = 8;
  miniCard(cards, "Patrimonio", money(d.netWorth.total, cur), C.text, d.netWorth.monthDelta != null ? signed(d.netWorth.monthDelta, cur) + " este mes" : "", plColor(d.netWorth.monthDelta || 0), 98);
  if (inv) {
    miniCard(cards, "Inversión mes", signed(inv.profit, cur), plColor(inv.profit), pct(inv.returnPct), plColor(inv.profit), 98);
    miniCard(cards, `Inversión ${dLabel.toLowerCase()}`, day ? signed(day.profit, cur) : "—", day ? plColor(day.profit) : C.faint, day ? pct(day.returnPct, 2) : "sin dato", day ? plColor(day.profit) : C.faint, 98);
  }
  w.addSpacer(10);
  const todayIdx = Math.max(0, new Date(d.generatedAt || Date.now()).getDate() - 1);
  const chart = w.addImage(dailyChart(d.dailyExpenses, inner, 40, todayIdx));
  chart.imageSize = new Size(inner, 40);
  w.addSpacer(2);
  text(w, "Gasto por día", 10, C.faint);
  w.addSpacer(8);
  categoryRows(w, d.topCategories || [], cur, inner, 4);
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
  menu.title = "Finexa · Resumen del mes";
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
