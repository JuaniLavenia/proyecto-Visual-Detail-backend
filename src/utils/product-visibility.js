/**
 * Product visibility rules for public catalog responses.
 * The wholesale price (`precioMayorista`) is only visible to mayoristas and
 * admins; anonymous visitors and minoristas never receive the field.
 */

const WHOLESALE_PRICE_ROLES = ['mayorista', 'admin'];

const canSeeWholesalePrice = (role) => WHOLESALE_PRICE_ROLES.includes(role);

/**
 * Returns the product as a plain object, without `precioMayorista` unless
 * the role may see it. Accepts Mongoose documents and plain objects.
 */
const toPublicProduct = (product, role) => {
  if (!product) return product;
  const plain = typeof product.toJSON === 'function' ? product.toJSON() : { ...product };
  if (!canSeeWholesalePrice(role)) {
    delete plain.precioMayorista;
  }
  return plain;
};

module.exports = {
  canSeeWholesalePrice,
  toPublicProduct,
};
