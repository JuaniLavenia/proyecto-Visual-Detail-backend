/**
 * Plans the one-off move of Product.stock into the main store's Inventario
 * (see scripts/migrate-inventory.js). Pure: it only compares what it is given.
 *
 * - A product without a stock row gets one with its current Product.stock.
 * - A missing, negative or non-integer Product.stock becomes 0 and is reported.
 * - A product that already has a row is left alone (idempotent); if its row
 *   differs from Product.stock it is reported, never changed.
 *
 * @param {{products: Array<{_id, name, stock}>, inventory: Array<{producto, cantidad}>}} input
 * @returns {{create: Array<{productId, name, cantidad}>, invalid: Array<{productId, name, stock}>,
 *   mismatched: Array<{productId, name, stock, cantidad}>, alreadyMigrated: number}}
 */
const planInventoryMigration = ({ products, inventory }) => {
  const stockById = new Map(inventory.map((row) => [String(row.producto), row.cantidad]));
  const plan = { create: [], invalid: [], mismatched: [], alreadyMigrated: 0 };

  for (const { _id, name, stock } of products) {
    const id = String(_id);

    if (stockById.has(id)) {
      plan.alreadyMigrated += 1;
      const cantidad = stockById.get(id);
      if (cantidad !== stock) {
        plan.mismatched.push({ productId: _id, name, stock, cantidad });
      }
      continue;
    }

    const valid = Number.isInteger(stock) && stock >= 0;
    if (!valid) plan.invalid.push({ productId: _id, name, stock });
    plan.create.push({ productId: _id, name, cantidad: valid ? stock : 0 });
  }

  return plan;
};

module.exports = { planInventoryMigration };
