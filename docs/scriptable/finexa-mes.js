// Finexa · Resumen del mes — widget para la app Scriptable (iPhone).
// Variables: icon-color: green; icon-glyph: chart-pie;
//
// Qué hace: pide a tu backend el resumen del mes (ingresos, gastos, ahorro, patrimonio, categorías) y lo dibuja.
// Tamaños: pequeño, mediano, grande y pantalla de bloqueo (rectángulo, línea y círculo).
// El token NO está en el código: la primera vez que ejecutas el script dentro de Scriptable te lo pide y lo guarda
// en el llavero de iOS. Instrucciones completas en docs/scriptable/README.md.

const BASE_URL = "https://finexabackendd-production.up.railway.app";
const OPEN_URL = "https://finexa-frontend.vercel.app"; // lo que abre el widget al tocarlo
const TOKEN_KEY = "finexa_widget_token";
const CACHE_FILE = "finexa-mes-cache.json";
const REFRESH_MINUTES = 30;

// ── Colores (claro / oscuro) ────────────────────────────────────────────────
const dyn = (light, dark) => Color.dynamic(new Color(light), new Color(dark));
const COLOR = {
  bg: dyn("#FFFFFF", "#1C1C1E"),
  text: dyn("#111827", "#F5F5F7"),
  muted: dyn("#6B7280", "#9CA3AF"),
  good: dyn("#1E7B34", "#34C759"),
  bad: dyn("#C62828", "#FF6B6B"),
  accent: dyn("#2563EB", "#60A5FA"),
  track: dyn("#E5E7EB", "#3A3A3C"),
};

// ── Formato ─────────────────────────────────────────────────────────────────
const money = (n, cur = "EUR", decimals = 0) =>
  Number(n || 0).toLocaleString("es-ES", { style: "currency", currency: cur, minimumFractionDigits: decimals, maximumFractionDigits: decimals });
const signed = (n, cur, decimals = 0) => (n > 0 ? "+" : "") + money(n, cur, decimals);
const pct = (n) => (n == null ? "" : (n > 0 ? "+" : "") + Number(n).toLocaleString("es-ES", { maximumFractionDigits: 1 }) + "%");
const monthName = (ym) => {
  const s = new Date(ym + "-01T12:00:00").toLocaleDateString("es-ES", { month: "long" });
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const plColor = (n) => (n >= 0 ? COLOR.good : COLOR.bad); // ganancia verde, pérdida roja
const ageText = (iso) => {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return min < 2 ? "ahora" : min < 90 ? `hace ${min} min` : `hace ${Math.round(min / 60)} h`;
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
  const fonts = { regular: Font.systemFont, medium: Font.mediumSystemFont, semibold: Font.semiboldSystemFont, bold: Font.boldSystemFont };
  t.font = (fonts[weight] || Font.systemFont)(size);
  t.textColor = color;
  t.lineLimit = opts.lines || 1;
  if (opts.minScale) t.minimumScaleFactor = opts.minScale;
  return t;
}

function statLine(parent, label, value, valueColor, size = 13) {
  const row = parent.addStack();
  row.layoutHorizontally();
  row.centerAlignContent();
  text(row, label, size, COLOR.muted);
  row.addSpacer();
  text(row, value, size, valueColor, "semibold", { minScale: 0.7 });
}

function dailyChart(values, width, height, color) {
  const max = Math.max(...values, 1);
  const dc = new DrawContext();
  dc.size = new Size(width, height);
  dc.opaque = false;
  dc.respectScreenScale = true;
  const n = values.length;
  const gap = 2;
  const barW = Math.max(2, (width - gap * (n - 1)) / n);
  dc.setFillColor(color);
  values.forEach((v, i) => {
    const h = Math.max(v > 0 ? 2 : 1, (v / max) * height);
    dc.fillRect(new Rect(i * (barW + gap), height - h, barW, h));
  });
  return dc.getImage();
}

function categoryRows(parent, cats, cur, rowWidth, max = 4) {
  const top = cats.slice(0, max);
  const maxAmount = Math.max(...top.map((c) => c.amount), 1);
  top.forEach((c, i) => {
    const row = parent.addStack();
    row.layoutVertically();
    row.spacing = 2;
    const head = row.addStack();
    head.layoutHorizontally();
    text(head, `${c.emoji || "•"} ${c.name}`, 12, COLOR.text, "regular", { minScale: 0.7 });
    head.addSpacer();
    text(head, money(c.amount, cur), 12, COLOR.muted, "medium");
    const track = row.addStack();
    track.size = new Size(rowWidth, 5);
    track.backgroundColor = COLOR.track;
    track.cornerRadius = 2.5;
    track.layoutHorizontally();
    const bar = track.addStack();
    bar.size = new Size(Math.max(4, (c.amount / maxAmount) * rowWidth), 5);
    bar.backgroundColor = COLOR.accent;
    bar.cornerRadius = 2.5;
    if (i < top.length - 1) parent.addSpacer(7);
  });
}

// ── Widgets ─────────────────────────────────────────────────────────────────
function messageWidget(msg) {
  const w = new ListWidget();
  w.backgroundColor = COLOR.bg;
  w.url = OPEN_URL;
  text(w, "Finexa", 13, COLOR.muted, "semibold");
  w.addSpacer(4);
  text(w, msg, 15, COLOR.text, "semibold", { lines: 3 });
  w.addSpacer(4);
  const needsSetup = /token/i.test(msg);
  text(w, needsSetup ? "Abre el script en Scriptable para configurarlo." : "Se actualizará cuando haya conexión.", 11, COLOR.muted, "regular", { lines: 3 });
  return w;
}

function buildWidget(res, family) {
  if (!res.data) return messageWidget(res.error || "No hay datos");
  const d = res.data;
  const cur = d.currency || "EUR";
  const goodSavings = d.savings >= 0;
  const savingsColor = goodSavings ? COLOR.good : COLOR.bad;
  const month = monthName(d.month);
  const inv = d.investmentResult; // resultado de inversiones del mes; null si no hay inversiones
  const footer = res.stale ? `Sin conexión · ${ageText(res.savedAt)}` : `Actualizado ${ageText(res.savedAt)}`;

  const w = new ListWidget();
  w.url = OPEN_URL;
  w.refreshAfterDate = new Date(Date.now() + REFRESH_MINUTES * 60000);

  // Pantalla de bloqueo: sin colores (iOS los quita), solo texto corto.
  if (family === "accessoryInline") {
    w.addText(`Ahorro ${month.slice(0, 3)}: ${signed(d.savings, cur)}`);
    return w;
  }
  if (family === "accessoryCircular") {
    text(w, `${Math.round(d.savingsRate)}%`, 18, COLOR.text, "bold");
    text(w, "ahorro", 9, COLOR.muted);
    return w;
  }
  if (family === "accessoryRectangular") {
    text(w, `Ahorro de ${month.toLowerCase()}`, 12, COLOR.text, "semibold");
    text(w, signed(d.savings, cur), 17, COLOR.text, "bold", { minScale: 0.7 });
    text(w, `Gastos ${money(d.expenses, cur)}`, 12, COLOR.muted);
    return w;
  }

  w.backgroundColor = COLOR.bg;
  w.setPadding(14, 14, 12, 14);

  if (family === "small") {
    text(w, month, 12, COLOR.muted, "semibold");
    w.addSpacer(2);
    text(w, "Ahorro", 11, COLOR.muted);
    text(w, signed(d.savings, cur), 26, savingsColor, "bold", { minScale: 0.6 });
    text(w, `${Math.round(d.savingsRate)}% de tus ingresos`, 11, COLOR.muted, "regular", { minScale: 0.8 });
    w.addSpacer();
    statLine(w, "Ingresos", money(d.income, cur), COLOR.text, 12);
    statLine(w, "Gastos", money(d.expenses, cur), COLOR.text, 12);
    if (inv) statLine(w, "Inversión", signed(inv.profit, cur), plColor(inv.profit), 12);
    return w;
  }

  if (family === "medium") {
    const row = w.addStack();
    row.layoutHorizontally();
    const left = row.addStack();
    left.layoutVertically();
    left.size = new Size(130, 0);
    text(left, month, 13, COLOR.muted, "semibold");
    left.addSpacer(4);
    text(left, "Ahorro", 12, COLOR.muted);
    text(left, signed(d.savings, cur), 28, savingsColor, "bold", { minScale: 0.6 });
    text(left, `${Math.round(d.savingsRate)}% de tus ingresos`, 11, COLOR.muted, "regular", { minScale: 0.8 });
    if (inv) {
      left.addSpacer(8);
      text(left, "Inversión este mes", 11, COLOR.muted);
      text(left, signed(inv.profit, cur), 15, plColor(inv.profit), "semibold", { minScale: 0.7 });
    }
    row.addSpacer(16);
    const right = row.addStack();
    right.layoutVertically();
    right.spacing = 5;
    statLine(right, "Ingresos", money(d.income, cur), COLOR.text);
    statLine(right, "Gastos", money(d.expenses, cur), COLOR.text);
    if (d.expensesPct != null) statLine(right, "vs mes anterior", pct(d.expensesPct), d.expensesPct <= 0 ? COLOR.good : COLOR.bad, 12);
    statLine(right, "Patrimonio", money(d.netWorth.total, cur), COLOR.text);
    if (d.netWorth.monthDelta != null) statLine(right, "este mes", signed(d.netWorth.monthDelta, cur), d.netWorth.monthDelta >= 0 ? COLOR.good : COLOR.bad, 12);
    w.addSpacer();
    text(w, footer, 10, COLOR.muted);
    return w;
  }

  // large
  const inner = 314; // ancho útil (342 - márgenes)
  text(w, month, 14, COLOR.muted, "semibold");
  w.addSpacer(4);
  const head = w.addStack();
  head.layoutHorizontally();
  head.bottomAlignContent();
  const big = head.addStack();
  big.layoutVertically();
  text(big, "Ahorro", 12, COLOR.muted);
  text(big, signed(d.savings, cur), 34, savingsColor, "bold", { minScale: 0.6 });
  head.addSpacer();
  const side = head.addStack();
  side.layoutVertically();
  side.size = new Size(150, 0);
  side.spacing = 3;
  statLine(side, "Ingresos", money(d.income, cur), COLOR.text);
  statLine(side, "Gastos", money(d.expenses, cur), COLOR.text);
  statLine(side, "Patrimonio", money(d.netWorth.total, cur), COLOR.text);
  if (inv) statLine(side, "Inversión", signed(inv.profit, cur), plColor(inv.profit));
  w.addSpacer(10);
  const chart = w.addImage(dailyChart(d.dailyExpenses, inner, 38, COLOR.accent));
  chart.imageSize = new Size(inner, 38);
  text(w, "Gasto por día", 10, COLOR.muted);
  w.addSpacer(10);
  categoryRows(w, d.topCategories || [], cur, inner, 4);
  w.addSpacer();
  text(w, footer, 10, COLOR.muted);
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
