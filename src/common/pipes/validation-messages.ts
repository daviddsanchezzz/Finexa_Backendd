import { BadRequestException, ValidationError } from '@nestjs/common';

/**
 * Convierte los errores de validación de class-validator (en inglés, uno por regla, pegados con comas) en UN mensaje
 * en español que la app puede mostrar tal cual: "Descripción: debe ser un texto. Nombre: no puede tener más de 80 caracteres."
 */

const FIELD_LABELS: Record<string, string> = {
  name: 'nombre',
  description: 'descripción',
  abbreviation: 'abreviatura',
  identificator: 'identificador',
  quantity: 'participaciones',
  initialInvested: 'aportado previamente',
  currency: 'moneda',
  provider: 'broker',
  type: 'tipo',
  riskType: 'tipo de riesgo',
  metadataUrl: 'enlace',
  amount: 'importe',
  amountIn: 'importe de entrada',
  amountOut: 'importe de salida',
  fee: 'comisión',
  date: 'fecha',
  startDate: 'fecha de inicio',
  endDate: 'fecha de fin',
  email: 'email',
  password: 'contraseña',
  title: 'título',
  notes: 'notas',
  budget: 'presupuesto',
  cost: 'coste',
  emoji: 'emoji',
  color: 'color',
  categoryId: 'categoría',
  subcategoryId: 'subcategoría',
  walletId: 'cartera',
  destination: 'destino',
  status: 'estado',
  balance: 'saldo',
  location: 'ubicación',
  label: 'etiqueta',
  body: 'texto',
};

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// Algunos campos se llaman distinto en la pantalla que en la API: el mensaje debe usar el nombre que ve la persona.
// Clave: nombre de la clase DTO -> propiedad -> etiqueta. (p. ej. en el formulario de inversión, "Broker" se guarda en `description`.)
const LABEL_OVERRIDES: Record<string, Record<string, string>> = {
  CreateInvestmentAssetDto: { description: 'broker', provider: 'gestora' },
  UpdateInvestmentAssetDto: { description: 'broker', provider: 'gestora' },
};

/** Nombre legible del campo: último tramo de la ruta ("items.0.name" -> "Nombre"). */
export function fieldLabel(path: string, dtoName?: string): string {
  const last = path.split('.').filter((p) => !/^\d+$/.test(p)).pop() ?? path;
  const override = dtoName ? LABEL_OVERRIDES[dtoName]?.[last] : undefined;
  return cap(override ?? FIELD_LABELS[last] ?? last.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase());
}

// Reglas de tipo: si fallan, las de longitud/rango no aportan nada ("debe ser un texto" ya lo dice todo).
const TYPE_RULES = new Set([
  'isString', 'isNumber', 'isInt', 'isBoolean', 'isDateString', 'isDate', 'isISO8601', 'isEnum', 'isArray', 'isObject', 'isEmail', 'isUrl', 'isIn',
]);

const nums = (msg: string) => (msg.match(/-?\d+(?:\.\d+)?/g) ?? []).map(String);

function translate(key: string, original: string): string {
  const n = nums(original);
  switch (key) {
    case 'isString': return 'debe ser un texto';
    case 'isNotEmpty': return 'no puede estar vacío';
    case 'maxLength': return `no puede tener más de ${n[0]} caracteres`;
    case 'minLength': return `debe tener al menos ${n[0]} caracteres`;
    case 'length': return n.length >= 2 ? `debe tener entre ${n[0]} y ${n[1]} caracteres` : 'tiene una longitud no válida';
    case 'isNumber': return 'debe ser un número';
    case 'isInt': return 'debe ser un número entero';
    case 'isPositive': return 'debe ser mayor que 0';
    case 'min': return `no puede ser menor que ${n[0]}`;
    case 'max': return `no puede ser mayor que ${n[0]}`;
    case 'isBoolean': return 'debe ser sí o no';
    case 'isEnum':
    case 'isIn': {
      const list = original.includes(':') ? original.split(':').slice(1).join(':').trim() : '';
      return list ? `debe ser uno de estos valores: ${list}` : 'no es un valor válido';
    }
    case 'isDateString':
    case 'isDate':
    case 'isISO8601': return 'debe ser una fecha válida';
    case 'isEmail': return 'no es un email válido';
    case 'isUrl': return 'no es una URL válida';
    case 'isArray': return 'debe ser una lista';
    case 'arrayNotEmpty': return 'no puede estar vacía';
    case 'isObject': return 'debe ser un objeto';
    case 'matches':
      // Con mensaje propio (p. ej. "debe ser un código ISO 4217") se respeta; el de por defecto es una regex ilegible.
      return /must match .* regular expression/.test(original) ? 'no tiene un formato válido' : original;
    default:
      return original;
  }
}

type FlatError = { field: string; label: string; messages: string[] };

function flatten(errors: ValidationError[], parent = ''): FlatError[] {
  const out: FlatError[] = [];
  for (const e of errors) {
    const path = parent ? `${parent}.${e.property}` : e.property;
    if (e.constraints) {
      const keys = Object.keys(e.constraints);
      const typeKeys = keys.filter((k) => TYPE_RULES.has(k));
      const shown = typeKeys.length ? typeKeys : keys;
      const label = fieldLabel(path, (e.target as object | undefined)?.constructor?.name);
      out.push({ field: path, label, messages: shown.map((k) => translate(k, e.constraints![k])) });
    }
    if (e.children?.length) out.push(...flatten(e.children, path));
  }
  return out;
}

/** exceptionFactory del ValidationPipe: 400 con `message` en español (una sola cadena) y el detalle por campo en `errors`. */
export function buildValidationException(errors: ValidationError[]): BadRequestException {
  const flat = flatten(errors);
  const message = flat.map((f) => `${f.label}: ${f.messages.join(', ')}`).join('. ') + (flat.length ? '.' : '');
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    message: message || 'Los datos enviados no son válidos.',
    errors: flat.map(({ field, messages }) => ({ field, messages })),
  });
}
