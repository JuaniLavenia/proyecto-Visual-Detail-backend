# Visual Detailing — Backend

API REST para el e-commerce de Visual Detailing. Maneja productos, marcas y categorías, usuarios, autenticación, carrito, favoritos y pedidos.

## Stack

| Tecnología | Propósito |
|---|---|
| **Node.js 20** | Runtime |
| **Express** | Framework web |
| **MongoDB + Mongoose** | Base de datos |
| **JWT** | Autenticación (access + refresh token) |
| **Bcryptjs** | Hash de contraseñas |
| **Multer** | Recepción del archivo Excel en la importación de productos |
| **XLSX** | Importación/exportación de productos en Excel |
| **Express-Validator** | Validación de requests |
| **Helmet + express-rate-limit** | Seguridad |
| **Nodemailer** | Envío de emails (recuperación de contraseña, invitaciones) |

## Estructura del proyecto

```
src/
├── config/index.js      # Configuración con convict (variables de entorno)
├── controllers/         # Controladores (capa HTTP)
├── middleware/          # auth, admin, validación, errores, rate limiting
├── models/              # Schemas de Mongoose (User, Product, Brand, Category, Cart, Favorite, Order, Sucursal, Inventario, MovimientoStock)
├── routes/              # Definición de rutas (todas montadas bajo /api)
├── services/            # Lógica de negocio (separada de HTTP)
├── validators/          # Reglas de express-validator por recurso
├── utils/               # Sanitización de queries, formato de respuestas, mailer, CORS
├── test-helpers/        # Utilidades para los tests
├── app.js               # Configuración de Express
├── db.js                # Conexión a MongoDB (una por proceso, reintenta si falla)
├── netlify-handler.js   # Adaptador de Express a Netlify Functions
└── server.js            # Entry point como servidor (local, Docker)
netlify/functions/api.js # Entry point en Netlify
scripts/
├── seed-taxonomy.js     # Carga inicial de marcas y categorías
├── normalize-names.js   # Normaliza nombres existentes (productos, marcas, categorías)
├── backfill-home-taxonomy.js # Marca la home y carga las imágenes de categorías (una vez)
├── check-integrity.js   # Duplicados, contador de numeroPedido e índices antes de desplegar
└── migrate-inventory.js # Pasa Product.stock al inventario de la sucursal principal (una vez)
```

## Scripts

```bash
pnpm start              # Iniciar en producción (node src/server.js)
pnpm watch              # Iniciar con node --watch
pnpm dev                # Iniciar con nodemon (desarrollo)
pnpm test               # Tests con node --test (no necesitan MongoDB)
pnpm test:integration   # Tests contra un MongoDB real (transacciones, concurrencia, índices, migración); ver abajo
pnpm seed:taxonomy      # Cargar marcas y categorías en la base configurada
pnpm normalize:names    # Dry-run: muestra los nombres a normalizar y las colisiones; `pnpm normalize:names -- --apply` escribe
pnpm backfill:home      # Dry-run: marca para la home las marcas/categorías activas y carga las 5 imágenes de categorías vacías; `pnpm backfill:home -- --apply` escribe
pnpm check:integrity    # Dry-run: usuarios con más de un carrito o documento de favoritos, numeroPedido repetidos y el valor del contador; `pnpm check:integrity -- --apply` siembra el contador y construye los índices (rechaza los índices únicos con duplicados, nunca borra ni fusiona)
pnpm migrate:inventory  # Dry-run: muestra el stock que pasa al inventario de la sucursal principal; `pnpm migrate:inventory -- --apply` escribe (idempotente, correr después de desplegar)
```

### Tests de integración

`pnpm test:integration` corre los servicios reales contra un MongoDB con replica set (Atlas) para probar lo que los tests unitarios solo simulan: pedidos concurrentes sobre el mismo stock, carreras entre cancelar y completar, el índice de sucursal principal y el script de migración.

**Borran su base entera antes y después**, así que usan solo `MONGODB_TEST_URI` (nunca `MONGODB_URI`) y se niegan a correr si el nombre de la base no termina en `-it` o `-test`:

```powershell
$env:MONGODB_TEST_URI="mongodb+srv://usuario:pass@cluster/visual-it?retryWrites=true&w=majority"
pnpm test:integration
```

También podés dejar `MONGODB_TEST_URI` en el `.env` (el valor de la terminal tiene prioridad). Usá una base descartable propia (por ejemplo `visual-it`), nunca la de QA ni la de producción.

## Configuración

Variables de entorno en `.env` (ver `.env-example`):

```env
NODE_ENV=development
PORT=5000
MONGODB_URI=mongodb://localhost:27017/visual-detail
JWT_SECRET=tu-secret-aqui
FRONTEND_URL=http://localhost:5173
# Orígenes extra separados por coma (opcional)
CORS_ORIGINS=
```

### Base de datos de desarrollo

En local, `MONGODB_URI` debe apuntar a una base de **desarrollo**, nunca a la de producción: la de producción tiene clientes reales y cualquier prueba que envíe mails (recuperación de contraseña, invitaciones) les llegaría a ellos.

Para poblar la base de desarrollo, copiar las colecciones de catálogo desde producción (por ejemplo con `mongodump`/`mongorestore` o exportando desde Compass) y **no** copiar usuarios ni pedidos reales. Para probar, crear usuarios descartables con emails `@example.test`.

### Producción

- `NODE_ENV=production` y un `JWT_SECRET` propio: el servidor no arranca con el secret por defecto.
- `FRONTEND_URL` debe ser la URL real del frontend; otros orígenes van en `CORS_ORIGINS`.
- Los cambios de rol, desactivación y borrado de admins usan transacciones, que requieren un replica set (Atlas lo tiene).

## Formato de respuestas

Todas las respuestas siguen un formato estándar:

```json
// Éxito
{
  "success": true,
  "data": { ... },
  "message": "Producto creado"
}

// Paginado (listado de productos)
{
  "success": true,
  "data": [...],
  "pagination": {
    "currentPage": 1,
    "totalPages": 5,
    "totalProducts": 48
  }
}

// Error
{
  "success": false,
  "error": {
    "message": "Producto no encontrado",
    "code": "PRODUCT_NOT_FOUND"
  }
}

// Error de validación (400): solo el primer error por campo, sin repetir el valor enviado
{
  "success": false,
  "error": {
    "message": "Email inválido",
    "code": "VALIDATION_ERROR",
    "details": [{ "field": "email", "message": "Email inválido" }]
  }
}
```

En desarrollo (`NODE_ENV=development`) los errores incluyen además `error.stack`.

## Roles

- `minorista` (por defecto al registrarse): ve y compra a precio minorista (`price`).
- `mayorista`: compra a `precioMayorista` cuando el producto lo tiene.
- `admin`: acceso a las rutas de administración.
- `sucursal`: cuenta del local físico, atada a una sucursal. Solo entra al modo venta (`/api/pos/*`) y puede leer el catálogo público (con precio minorista); cualquier otra ruta autenticada (carrito, pedidos, perfil, admin) responde `403 STORE_ACCOUNT_RESTRICTED` ("Esta cuenta solo puede usar el modo venta"). La crea un admin como cualquier usuario, con `role: "sucursal"` y opcionalmente `sucursal` (por defecto la principal).

## Endpoints

Todas las rutas van bajo `/api`. "Auth" = requiere `Authorization: Bearer <accessToken>`; "Admin" = además rol `admin`.

### Autenticación

| Método | Ruta | Descripción |
|---|---|---|
| `POST` | `/api/register` | Registro de usuario |
| `POST` | `/api/login` | Inicio de sesión; devuelve access y refresh token |
| `POST` | `/api/refresh` | Nuevo par de tokens a partir de `{ refreshToken }` |
| `POST` | `/api/logout` | Invalida el `{ refreshToken }` |
| `POST` | `/api/forgot` | Envía el mail de recuperación de contraseña. Responde siempre lo mismo y tarda al menos 8 s, exista o no el email |
| `POST` | `/api/reset/:id/:token` | Define una nueva contraseña con el link del mail |

### Usuarios

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/user/:id` | Auth | Perfil propio (un admin puede ver cualquiera) |
| `PUT` | `/api/user/:id` | Auth | Editar `name`, `phone` y `direccion` del perfil propio (`phone: ""` y `direccion: null` lo borran). `direccion` = `{ calle, ciudad, indicaciones? }` (calle hasta 120 caracteres, ciudad hasta 60, indicaciones hasta 200; todo texto, sin espacios de más): inválida responde `400 VALIDATION_ERROR` ("Dirección inválida: ..."). El email solo lo cambia un admin (`PATCH /api/users/:id`) |
| `GET` | `/api/users` | Admin | Listado paginado con búsqueda, filtros (`role`, `status`), orden y KPIs |
| `POST` | `/api/users` | Admin | Crear/invitar un usuario (envía mail) |
| `PATCH` | `/api/users/:id` | Admin | Editar `name`, `email`, `role`, `isActive` o `sucursal` (solo para cuentas `sucursal`; cambiarla cierra su sesión) |
| `PUT` | `/api/users/:id/role` | Admin | Cambiar el rol |
| `DELETE` | `/api/users/:id` | Admin | Eliminar un usuario sin pedidos |
| `POST` | `/api/users/:id/password-reset` | Admin | Enviar link de recuperación de contraseña |

### Vendedores y modo venta

Los vendedores no son usuarios del sitio: no inician sesión. La cuenta del local (rol `sucursal`) elige quién atiende con su PIN y recibe un token de vendedor (12 h, `JWT_SELLER_EXPIRY`) que se manda en el header `X-Seller-Token`; cada venta registra a ese vendedor. Los problemas del vendedor responden `403`, nunca `401`, para que el front pida el PIN de nuevo sin cerrar la sesión del local.

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/sucursales` | Admin | Listado de sucursales |
| `GET` | `/api/ventas/resumen?sucursal=&fecha=AAAA-MM-DD` | Admin | Resumen del día de una sucursal (por defecto la principal y hoy; el día es el de Argentina, UTC-3): `{ sucursal: { _id, nombre }, fecha, cantidadVentas, total, envios, mostrador: { cantidad, total }, pedidosWeb: { cantidad, total }, porMedioPago: [{ medioPago, cantidad, total }], porVendedor: [{ vendedor, nombre, cantidad, total }] }`. Sale solo de las ventas, así que un pedido web cerrado en el local cuenta una vez; `total` incluye los envíos y `envios` es esa parte. Sucursal inexistente: `404 STORE_NOT_FOUND`; id o fecha mal formados: `400` |
| `GET` | `/api/vendedores` | Admin | Listado de vendedores (sin el PIN) |
| `POST` | `/api/vendedores` | Admin | Crear vendedor: `{ nombre, pin, sucursales? }` (PIN de 4 a 6 números, como texto; sin sucursales, la principal) |
| `PATCH` | `/api/vendedores/:id` | Admin | Editar `nombre`, `pin`, `sucursales` o `activo`. Un PIN nuevo también lo desbloquea. No se borran: se desactivan |
| `PUT` | `/api/vendedores/:id/soy-yo` | Admin | "Soy yo": vincula un vendedor activo al admin que hace la llamada (nunca a otro usuario; no lee el body). Un usuario tiene un solo vendedor: el que tenía antes queda desvinculado. Vendedor de otro usuario: `409 SELLER_ALREADY_LINKED`; inexistente o desactivado: `404 VENDEDOR_NOT_FOUND`. El listado de vendedores devuelve `usuario` |
| `DELETE` | `/api/vendedores/:id/soy-yo` | Admin | Desvincula el vendedor, solo si está vinculado al admin que hace la llamada (si no, `404 SELLER_NOT_LINKED`) |
| `GET` | `/api/pos/vendedores` | Sucursal | Vendedores activos de la sucursal de la cuenta |
| `POST` | `/api/pos/vendedor-activo` | Sucursal | `{ vendedorId, pin }` → `{ token, vendedor }`. PIN incorrecto: `400 INVALID_PIN` ("PIN incorrecto. Te quedan N intento(s)"); al 5.º seguido se bloquea 15 minutos: `429 PIN_LOCKED` |
| `GET` | `/api/pos/sesion` | Sucursal + vendedor | Sucursal y vendedor activos. Sin vendedor válido: `403 SELLER_REQUIRED` |
| `GET` | `/api/pos/productos` | Sucursal + vendedor | Catálogo completo para la pantalla de venta: `{ _id, name, price, precioMayorista, capacity, stock }` con el stock de esa sucursal (la búsqueda se hace en el navegador) |
| `GET` | `/api/pos/clientes?q=` | Sucursal + vendedor | Busca clientes activos (minorista o mayorista) por nombre, email o teléfono (mínimo 2 caracteres, hasta 10). Devuelve `{ _id, name, phone, role, direccion? }` (`direccion` solo si el cliente la tiene: sirve para completar una venta "para enviar") |
| `POST` | `/api/pos/clientes` | Sucursal + vendedor | Registra un cliente nuevo `{ name, phone, email }`: cuenta web minorista (el rol nunca se toma del pedido) con invitación por mail válida 7 días. Responde `201 { cliente, inviteSent }`. Email de un cliente existente: `409 CLIENT_EXISTS` con `error.details.cliente`; de otra cuenta: `409 EMAIL_IN_USE` |
| `POST` | `/api/pos/ventas` | Sucursal + vendedor | Registra una venta: `{ lineas: [{ productId, cantidad }], medioPago, clienteId?, entrega?: { direccion }, costoEnvio? }` (`efectivo`, `transferencia`, `debito`, `credito`, `mercadopago`). Con `entrega` la venta es "para enviar" (queda pendiente de entrega); `costoEnvio` (número de 0 a 9 999 999, a mano) solo se acepta con `entrega` (si no, `400 SHIPPING_NOT_APPLICABLE`). Responde `201` con la venta |
| `GET` | `/api/pos/ventas/:id` | Sucursal + vendedor | Una venta de esa sucursal (para el ticket); de otra sucursal, `404 VENTA_NOT_FOUND` |
| `GET` | `/api/pos/pedidos` | Sucursal + vendedor | Pedidos web pendientes que reservaron stock, del más viejo al más nuevo (hasta 100): `{ _id, numeroPedido, fecha, clienteNombre, telefono, productos: [{ nombre, cantidad, precio }], total, tipoEntrega, direccionEnvio }` (`tipoEntrega` = `retiro` o `envio`; `direccionEnvio` es `null` en un retiro). Solo la sucursal principal los ve; las demás reciben `[]` |
| `POST` | `/api/pos/pedidos/:id/cerrar` | Sucursal + vendedor | Cierra un pedido web en el local: `{ medioPago, costoEnvio? }`. Responde `201` con la venta creada (`pedidoOrigen` = el pedido). `costoEnvio` (opcional, por defecto 0) solo corresponde a un pedido de envío; en un retiro con costo mayor a 0 responde `400 SHIPPING_NOT_APPLICABLE` |
| `GET` | `/api/pos/envios` | Sucursal + vendedor | "Envíos pendientes" de la sucursal (ventas con `entrega.estado: "pendiente"`, de mostrador y de pedidos web cerrados en el local), del más viejo al más nuevo (hasta 100): `{ _id, numeroVenta, fecha, origen: "local" \| "web", numeroPedido, clienteNombre, telefono, direccion, productos: [{ nombre, cantidad }], costoEnvio, total, medioPago }` |
| `POST` | `/api/pos/envios/:ventaId/entregado` | Sucursal + vendedor | Marca un envío como entregado (no lee nada del body: el vendedor y la sucursal salen de la sesión). Responde `200` con la venta. Ya entregado o ganado por otra llamada: `409 DELIVERY_ALREADY_DONE`; venta de otra sucursal, inexistente o que no es un envío: `404 DELIVERY_NOT_FOUND` |
| `GET` | `/api/pos-admin/pedidos` | Admin + vendedor vinculado | Igual que `GET /api/pos/pedidos`, desde el admin, sobre la sucursal principal |
| `POST` | `/api/pos-admin/pedidos/:id/cerrar` | Admin + vendedor vinculado | Igual que `POST /api/pos/pedidos/:id/cerrar` (mismo body y validación); la venta queda a nombre del vendedor vinculado al admin |
| `GET` | `/api/pos-admin/envios` | Admin + vendedor vinculado | Igual que `GET /api/pos/envios`, sobre la sucursal principal |
| `POST` | `/api/pos-admin/envios/:ventaId/entregado` | Admin + vendedor vinculado | Igual que `POST /api/pos/envios/:ventaId/entregado`; queda como entregado por el vendedor vinculado |

Ventas: los precios los pone el servidor con la misma regla que los pedidos web (minorista, o `precioMayorista` si el cliente es mayorista y el producto lo tiene; sin cliente es consumidor final) y nunca los manda el cliente. Quedan copiados en la venta junto con el nombre del producto, del vendedor y del cliente. Un cliente inexistente o dado de baja responde `400 CLIENT_NOT_FOUND`. Solo un admin puede pasar un cliente a mayorista. Las cantidades del mismo producto se suman en una línea. El stock se descuenta en la sucursal de la cuenta en la misma transacción que la venta (movimientos `venta`, motivo `Venta #N`); si algo no alcanza responde `409 OUT_OF_STOCK` como un pedido web y no se guarda nada. Una venta y un pedido web que compiten por la última unidad nunca la venden dos veces. `numeroVenta` sale de su propio contador fuera de la transacción, así que una venta rechazada puede dejar un número salteado.

Envíos: un pedido web puede ser `retiro` (por defecto, también los pedidos anteriores a esta función) o `envio`. Una venta de mostrador "para enviar" y un pedido web de envío cerrado en el local terminan igual: una `Venta` con `entrega: { direccion, estado: "pendiente" }` que aparece en `GET /api/pos/envios`. `costoEnvio` es siempre manual (el pedido web nace con 0 y el costo se define al cerrarlo) y el `total` de la venta **incluye** el envío: las líneas suman `total - costoEnvio` (las ventas existentes tienen `costoEnvio` 0 y su total no cambia). Marcar entregado usa una actualización condicionada a `entrega.estado: "pendiente"`, así que con llamadas en paralelo solo una gana y guarda el vendedor y la fecha (`entregadoPor`, `entregadoEn`). La cuenta de la sucursal nunca escribe en el perfil de un cliente.

Dueño desde el admin: el admin vincula su usuario a un vendedor ("Soy yo", `PUT /api/vendedores/:id/soy-yo`) y desde el admin cierra pedidos web y marca envíos con `/api/pos-admin/*`, sin PIN (ya entró con su contraseña). Todo queda a nombre de ese vendedor, en la sucursal principal. Sin un vendedor activo vinculado esas rutas responden `403 ADMIN_SELLER_REQUIRED`; un vendedor desactivado deja de actuar por el admin.

Pedidos web en el local: cerrar un pedido lo pasa a `Completado` y crea una venta con los precios del pedido, el cliente del pedido, el vendedor activo y el medio de pago, en una sola transacción. La venta **consume la reserva** del pedido: no mueve stock, porque ya se descontó al crearse el pedido. El pedido queda enlazado (`venta`) y desde entonces no se puede cambiar de estado: `409 ORDER_CLOSED_AT_STORE` ("Este pedido se cerró en el local con una venta y ya no se puede cambiar"), así nunca devuelve un stock que ya se vendió. Un pedido que ya no está pendiente responde `409 ORDER_NOT_PENDING`; uno anterior a las reservas de stock no aparece en la lista y responde `409 ORDER_NOT_CLOSABLE` (se cierra desde el admin); si otro cierre o una cancelación gana mientras tanto, `409 ORDER_CHANGED`. Dos cierres del mismo pedido nunca crean dos ventas (además hay un índice único sobre `pedidoOrigen`). El admin puede seguir cancelando los pendientes desde la pantalla de pedidos.

"Sucursal" = cuenta con rol `sucursal` de una sucursal activa; otro rol recibe `403 STORE_ACCOUNT_REQUIRED` y una sucursal desactivada `403 STORE_INACTIVE`. Cada intento de PIN se descuenta antes de comparar, con una actualización atómica: aunque lleguen muchos intentos en paralelo, nunca se prueban más de 5 PIN por bloqueo.

### Productos

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/productos` | Público | Listado paginado con filtros combinables (`brand`, `category`, `search`, `sort`, `stock` = `in` / `out`, `page`, `limit`). `precioMayorista` solo se incluye para `mayorista` y `admin` (token opcional) |
| `GET` | `/api/productos/:id` | Público | Detalle de producto. `precioMayorista` solo se incluye para `mayorista` y `admin` (token opcional) |
| `GET` | `/api/productos/stats` | Admin | Estadísticas agregadas (total, en stock, sin stock, valor total) |
| `GET` | `/api/productos/export` | Admin | Exportar a XLSX |
| `POST` | `/api/productos/bulk-upload` | Admin | Importar desde `.xlsx`, `.xls` o `.csv` (multipart, campo `file`, máx. 5 MB). Encabezados en las primeras 10 filas, sin importar mayúsculas ni tildes; todo o nada: si una fila falla responde 400 `INVALID_SHEET` con `error.details: [{ row, column, message }]`. Marca y categoría tienen que existir y estar activas; un producto se identifica por nombre + capacidad + marca (sin importar mayúsculas, tildes ni espacios) y se actualiza si ya existe. Campo opcional `mode`: `upsert` (por defecto) o `replace`, que valida toda la planilla y recién entonces borra todos los productos y carga los nuevos en una transacción |
| `GET` | `/api/productos/template` | Admin | Plantilla `.xlsx` vacía con los encabezados de la importación |
| `POST` | `/api/productos` | Admin | Crear producto (JSON) |
| `PUT` | `/api/productos/:id` | Admin | Actualizar producto |
| `DELETE` | `/api/productos/:id` | Admin | Eliminar producto |

### Marcas y categorías

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/brands`, `/api/categories` | Público | Solo las activas |
| `GET` | `/api/brands?home=true`, `/api/categories?home=true` | Público | Activas y marcadas para la home (`_id`, `name`, `slug`, `image`), por `sortOrder` y nombre |
| `GET` | `/api/brands/all`, `/api/categories/all` | Admin | Todas, incluidas las inactivas |
| `POST` | `/api/brands`, `/api/categories` | Admin | Crear |
| `PUT` | `/api/brands/:id`, `/api/categories/:id` | Admin | Actualizar (parcial). Al renombrar, los productos con el nombre anterior pasan al nuevo; 409 si el nombre ya existe |
| `DELETE` | `/api/brands/:id`, `/api/categories/:id` | Admin | Eliminar (409 si tiene productos asociados) |

### Carrito

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/cart/:userId` | Auth | Obtener carrito |
| `POST` | `/api/cart` | Auth | Agregar / actualizar cantidad (`{ productId, quantity? }`) |
| `DELETE` | `/api/cart/:userId/:productId` | Auth | Eliminar item |

### Favoritos

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/favorites/:userId` | Auth | Obtener favoritos |
| `POST` | `/api/favorites` | Auth | Agregar a favoritos (`{ productId }`) |
| `DELETE` | `/api/favorites/:userId/:productId` | Auth | Eliminar de favoritos |

### Pedidos

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `POST` | `/api/pedidos` | Auth | Crear pedido del usuario del token: `{ productos, telefono?, tipoEntrega?, direccion? }`. `tipoEntrega` = `retiro` (por defecto) o `envio`. Con `envio` hace falta una dirección `{ calle, ciudad, indicaciones? }`: la del body (que además pasa a ser la del perfil, igual que el teléfono y antes de crear el pedido) o la del perfil; sin ninguna responde `400 ADDRESS_REQUIRED` ("Necesitamos una dirección para el envío"). La dirección queda copiada en el pedido (`direccionEnvio`); en un retiro se ignora. El costo de envío no lo manda el cliente: se coordina y se define al cerrar el pedido en el local |
| `GET` | `/api/pedidos/:userId` | Auth | Pedidos de un usuario (propios, o cualquiera si es admin) |
| `PUT` | `/api/pedido/cancelar/:id` | Auth | Cancelar un pedido propio pendiente |
| `PUT` | `/api/pedido/modificar/:id` | Auth | Cambiar estado (`{ nuevoEstado }`): el admin cualquier estado, el dueño solo cancelar uno pendiente |
| `GET` | `/api/admin/pedidos` | Admin | Listado paginado (`page`, `limit`, `estado`, `search`) |
| `GET` | `/api/admin/pedidos/stats` | Admin | Estadísticas básicas de pedidos |
| `GET` | `/api/admin/pedidos/recent` | Admin | Pedidos recientes (`limit` 1-50) |
| `PUT` | `/api/admin/pedidos/:id/status` | Admin | Cambiar estado (`{ nuevoEstado }`) |
| `GET` | `/api/admin/estadisticas` | Admin | Estadísticas completas (pedidos, stock y usuarios) |

Body para crear un pedido (el dueño sale del token; nombre y precio salen de la base, nunca del cliente):

```json
{
  "productos": [{ "productId": "ObjectId", "cantidad": 2 }],
  "telefono": "381 4159688"
}
```

`telefono` es opcional si el perfil ya tiene uno; se normaliza a formato internacional (`+549...`) y se guarda también en el perfil.

Stock: al crearse, el pedido reserva su stock en la sucursal principal (en la misma transacción que el pedido y el vaciado del carrito). Si algún producto no alcanza responde `409 OUT_OF_STOCK` con un mensaje que nombra cada producto y lo que queda (por ejemplo `No hay stock suficiente de: Cera (quedan 1), Shampoo (sin stock)`) y no se crea nada. Al pasar a `Cancelado` el pedido devuelve su stock; al reabrir un cancelado (`Pendiente` o `Completado`) lo vuelve a reservar, con el mismo `409` si ya no alcanza. Si dos operaciones tocan el mismo stock o el mismo pedido a la vez, la que pierde se reintenta sola, con esperas crecientes, durante hasta 6 segundos; si igual no puede responde `409 WRITE_CONFLICT` ("Hubo otra operación al mismo tiempo. Intentá de nuevo") sin guardar nada. Un cambio de estado que ve el pedido ya modificado responde `409 ORDER_CHANGED`.

## Modelo de datos

### User
```json
{
  "email": "string (único)",
  "password": "string (hash bcrypt)",
  "role": "minorista | mayorista | admin | sucursal",
  "sucursal": "ObjectId (solo cuentas sucursal)",
  "name": "string",
  "phone": "string",
  "direccion": { "calle": "string", "ciudad": "string", "indicaciones": "string (opcional)" },
  "isActive": "boolean"
}
```

### Product
```json
{
  "name": "Clay Lub",
  "description": "Limpiador...",
  "image": "1683674674108-Clay-Lub.png",
  "price": 4300,
  "precioMayorista": 3500,
  "stock": 3,
  "capacity": "600ml",
  "category": "Línea Profesional",
  "brand": "Toxic-Shine"
}
```

`stock` es una copia del stock de la sucursal principal (de donde vende la tienda web). La fuente de verdad es `Inventario`: solo `services/inventory.service.js` escribe stock, y actualiza `Inventario`, `MovimientoStock` y esta copia en la misma transacción.

### Sucursal / Inventario / MovimientoStock
```json
{ "nombre": "Local principal", "principal": true, "activa": true }
{ "producto": "ObjectId", "sucursal": "ObjectId", "cantidad": "number (entero ≥ 0, único por producto + sucursal)" }
{ "producto": "ObjectId", "sucursal": "ObjectId", "tipo": "venta | reserva | liberacion | ajuste | reposicion", "cantidad": "number (cambio con signo)", "saldo": "number (stock después del cambio)", "motivo": "string" }
```

Solo una sucursal puede ser `principal`; se crea sola la primera vez que se escribe stock. Borrar un producto borra su `Inventario` pero conserva sus movimientos.

### Vendedor
```json
{ "nombre": "Carlos", "pinHash": "string (hash bcrypt, nunca se devuelve)", "sucursales": ["ObjectId"], "activo": true, "intentosFallidos": 0, "bloqueadoHasta": "Date | null" }
```

### Venta
```json
{ "numeroVenta": 1, "sucursal": "ObjectId", "vendedor": "ObjectId", "vendedorNombre": "Carlos", "cliente": "ObjectId | null", "clienteNombre": "string | null", "lineas": [{ "producto": "ObjectId", "nombre": "Cera", "capacity": "500ml", "precioUnitario": 1500, "cantidad": 2, "subtotal": 3000 }], "total": 3500, "costoEnvio": 500, "entrega": { "direccion": { "calle": "string", "ciudad": "string", "indicaciones": "string" }, "estado": "pendiente | entregado", "entregadoEn": "Date | null", "entregadoPor": "string | null" }, "medioPago": "efectivo | transferencia | debito | credito | mercadopago" }
```

`total` incluye `costoEnvio` (por defecto 0). `entrega` es `null` para una venta entregada en el mostrador y para un pedido de retiro cerrado; las ventas anteriores a los envíos no tienen `entrega` ni `costoEnvio`. Índice nuevo `{ sucursal, entrega.estado, createdAt }` para la lista de envíos pendientes.

### Brand / Category
```json
{
  "name": "string (único)",
  "slug": "string (único, derivado del nombre)",
  "isActive": "boolean",
  "sortOrder": "number",
  "description": "string",
  "image": "string (vacío o URL http(s), máx. 2048)",
  "showOnHome": "boolean (default false)"
}
```

### Cart / Favorite
```json
{
  "userId": "ObjectId",
  "products": [{ "product": "ObjectId", "quantity": "number (solo Cart)" }]
}
```

### Order
```json
{
  "numeroPedido": "number",
  "usuario": "ObjectId",
  "productos": [{ "producto": "ObjectId", "nombre": "string", "cantidad": "number", "precio": "number" }],
  "total": "number",
  "estado": "Pendiente | Completado | Cancelado",
  "telefono": "string",
  "stockReservado": "boolean",
  "tipoEntrega": "retiro | envio",
  "direccionEnvio": { "calle": "string", "ciudad": "string", "indicaciones": "string (opcional)" },
  "costoEnvio": "number"
}
```

`tipoEntrega`, `direccionEnvio` y `costoEnvio` son del pedido con envío: los pedidos anteriores no los tienen y se leen como `retiro`, sin dirección y con costo 0. `direccionEnvio` es una copia de la dirección al hacer el pedido (no cambia si el cliente edita su perfil). `total` no incluye el envío (se suma en la venta al cerrar).

`precio` es el precio unitario al momento del pedido según el rol. Los pedidos viejos pueden no tener `producto`, `precio` ni `total`.

`stockReservado` indica si el pedido tiene su stock tomado. Los pedidos anteriores a las reservas no lo tienen (`false`): cancelarlos no devuelve stock que nunca descontaron.

## Seguridad

- **Helmet**: headers de seguridad HTTP
- **Rate limiting** (solo en rutas sensibles, por IP cada 15 min): login 10 intentos fallidos, refresh/logout 300, registro/recuperación/reset 30, envío de mails de recuperación 5, mails enviados por admins 30
- **Input sanitization**: sanitización de queries en los find/update
- **Password hashing**: bcryptjs con 12 salt rounds (también los PIN de vendedores)
- **PIN de vendedores**: 5 intentos fallidos seguidos bloquean al vendedor 15 minutos; el admin lo desbloquea poniéndole un PIN nuevo
- **JWT**: access token corto y refresh token rotativo (se guarda solo su hash)

## Deployment

### Netlify (Functions)

La app de Express corre como una única Netlify Function (`netlify/functions/api.js`, configurada en `netlify.toml`). No hay un servidor encendido: cada instancia abre la conexión a MongoDB en su primer request y la reutiliza mientras sigue viva (`src/db.js`). Si MongoDB no responde, la función contesta `503` con `code: DB_UNAVAILABLE`. Netlify solo publica `netlify/static` (un `robots.txt` que pide no indexar la API). Las imágenes de productos, marcas y categorías se cargan como links externos; el backend no sirve imágenes.

1. En Netlify, importar el repo. El build lo toma de `netlify.toml`.
2. Cargar las variables en *Site configuration → Environment variables*:
   - `NODE_ENV=production`, `MONGODB_URI`, `JWT_SECRET`, `FRONTEND_URL`, `CORS_ORIGINS` y las `SMTP_*`
   - `TRUST_PROXY=1` (respaldo: la IP del cliente sale del header `x-nf-client-connection-ip` de Netlify y, si falta, de `X-Forwarded-For`)
   - `MONGO_MAX_POOL_SIZE=5` (cada instancia abre su propio pool)
3. En MongoDB Atlas, permitir el acceso desde cualquier IP (`0.0.0.0/0`): las funciones no tienen IP fija.
4. En el front, apuntar `VITE_API_URL` a la URL del sitio de Netlify.

Límites a tener en cuenta: cada request tiene hasta 60 segundos y un body de hasta 6 MB (≈4,5 MB para archivos, que viajan en Base64). Los límites del rate limiting se cuentan por IP de cliente, pero cada instancia lleva su propia cuenta, así que son aproximados. Las respuestas binarias (el export de Excel) viajan en Base64: un tipo binario nuevo se agrega a `BINARY_CONTENT_TYPES` en `src/netlify-handler.js`. El plan gratis tiene un tope de créditos por mes: cada deploy a producción consume créditos, los deploy previews no.

Para probarlo en local con la CLI: `netlify dev`.

### Docker

También hay un `Dockerfile` (Node 20 + pnpm) para correrlo como servidor:

```bash
docker build -t visual-detail-backend .
docker run -p 5000:5000 --env-file .env visual-detail-backend

# Variables necesarias
# NODE_ENV=production, MONGODB_URI, JWT_SECRET, FRONTEND_URL
```

**Índices y numeración de pedidos**: antes de desplegar, correr `MONGODB_URI="<prod>" pnpm check:integrity` (dry-run). Sin duplicados: desplegar y después `pnpm check:integrity -- --apply` (o dejar que autoIndex construya los índices). Con duplicados: frenar y decidir qué hacer con ellos; el script no los toca. Al arrancar, el servidor siembra el contador de `numeroPedido` con el pedido más alto (idempotente). En Netlify no hay arranque: el primer pedido siembra el contador si falta.

**Home desde la base (marcas/categorías con `image` y `showOnHome`)**: desplegar primero el backend, después correr `pnpm backfill:home -- --apply` contra producción (conviene revisar antes el dry-run) y recién entonces desplegar el front, que lee `?home=true`.

## Versionado y releases

Las versiones siguen [SemVer](https://semver.org/lang/es/) y las calcula [release-please](https://github.com/googleapis/release-please) (`.github/workflows/release-please.yml`) a partir de los commits de `main`. Los PRs se mergean con **squash**, así el commit es el título del PR en formato Conventional Commits (con merge commit o rebase, release-please leería cada commit suelto):

| Commit | Versión |
|---|---|
| `fix`, `perf`, `revert`, `deps` | patch (`1.0.0` → `1.0.1`) |
| `feat(...)` | minor (`1.0.0` → `1.1.0`) |
| `feat(...)!` o `BREAKING CHANGE:` | major (`1.0.0` → `2.0.0`) |
| `docs`, `chore`, `ci`, `test`, `refactor`, `style`, `build` | no generan versión |

Con cada merge a `main`, release-please abre o actualiza un PR `chore(main): release X.Y.Z` que acumula los cambios. Al mergear ese PR se actualizan `package.json` y `CHANGELOG.md`, se crea el tag `vX.Y.Z` y se publica el GitHub Release. Netlify sigue desplegando cada merge a `main`; el tag marca qué versión está en producción.

La versión actual está en `.release-please-manifest.json`; la configuración, en `release-please-config.json`. Si un release del front necesita una versión mínima del backend, se indica en las notas del release del front.
