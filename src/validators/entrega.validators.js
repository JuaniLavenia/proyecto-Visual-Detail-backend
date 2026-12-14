// Delivery data shared by checkout, the profile and the sales mode: the
// "Simple" address (street and number, city, optional notes), the delivery
// type and the manual shipping cost.

const TIPOS_ENTREGA = ['retiro', 'envio'];
const MAX_CALLE_LENGTH = 120;
const MAX_CIUDAD_LENGTH = 60;
const MAX_INDICACIONES_LENGTH = 200;
const MAX_COSTO_ENVIO = 9999999;

const ADDRESS_INVALID_MESSAGE =
  `Dirección inválida: ingresá calle y número (hasta ${MAX_CALLE_LENGTH} caracteres) y ciudad (hasta ${MAX_CIUDAD_LENGTH}); ` +
  `las indicaciones son opcionales (hasta ${MAX_INDICACIONES_LENGTH})`;
const TIPO_ENTREGA_MESSAGE = `El tipo de entrega debe ser: ${TIPOS_ENTREGA.join(' o ')}`;
const COSTO_ENVIO_MESSAGE = `El costo de envío debe ser un número entre 0 y ${MAX_COSTO_ENVIO}`;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const cleanText = (value, max, { required }) => {
  if (value === undefined || value === null) return required ? null : undefined;
  // A real string: numbers and arrays are refused
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/\s+/g, ' ');
  if (text.length > max) return null;
  if (text === '') return required ? null : undefined;
  return text;
};

/**
 * Normalizes an address `{ calle, ciudad, indicaciones? }`: trimmed, spaces
 * collapsed, only these three keys kept (empty notes are dropped). Returns
 * null when it is not a valid address. Reads properties one by one, so a
 * Mongoose subdocument works too.
 */
const normalizeAddress = (value) => {
  if (!isRecord(value)) return null;
  const calle = cleanText(value.calle, MAX_CALLE_LENGTH, { required: true });
  const ciudad = cleanText(value.ciudad, MAX_CIUDAD_LENGTH, { required: true });
  const indicaciones = cleanText(value.indicaciones, MAX_INDICACIONES_LENGTH, { required: false });
  if (calle === null || ciudad === null || indicaciones === null) return null;
  return { calle, ciudad, ...(indicaciones !== undefined && { indicaciones }) };
};

const sameAddress = (a, b) =>
  Boolean(a && b) && a.calle === b.calle && a.ciudad === b.ciudad && (a.indicaciones ?? '') === (b.indicaciones ?? '');

/** A real JSON number between 0 and the maximum (strings and arrays are refused) */
const isValidShippingCost = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_COSTO_ENVIO;

const isTipoEntrega = (value) => typeof value === 'string' && TIPOS_ENTREGA.includes(value);

module.exports = {
  TIPOS_ENTREGA,
  MAX_CALLE_LENGTH,
  MAX_CIUDAD_LENGTH,
  MAX_INDICACIONES_LENGTH,
  MAX_COSTO_ENVIO,
  ADDRESS_INVALID_MESSAGE,
  TIPO_ENTREGA_MESSAGE,
  COSTO_ENVIO_MESSAGE,
  normalizeAddress,
  sameAddress,
  isValidShippingCost,
  isTipoEntrega,
};
