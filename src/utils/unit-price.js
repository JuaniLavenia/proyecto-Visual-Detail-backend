/**
 * Unit price for a buyer role, shared by web orders and store sales:
 * mayoristas pay the wholesale price when the product has one; everyone
 * else (and a sale without client) pays the retail price.
 */
const unitPriceFor = (product, role) =>
  role === 'mayorista' && typeof product.precioMayorista === 'number'
    ? product.precioMayorista
    : product.price;

module.exports = { unitPriceFor };
