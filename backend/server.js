const express = require("express");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const admin = require("firebase-admin");

const { JWT_SECRET, FIREBASE_SERVICE_ACCOUNT_JSON } = process.env;
const PORT = process.env.PORT || 3000;

if (!JWT_SECRET || JWT_SECRET.length < 16) {
  console.error("Falta JWT_SECRET (mínimo 16 caracteres).");
  process.exit(1);
}
if (!FIREBASE_SERVICE_ACCOUNT_JSON) {
  console.error("Falta FIREBASE_SERVICE_ACCOUNT_JSON.");
  process.exit(1);
}

let credenciales;
try {
  credenciales = JSON.parse(FIREBASE_SERVICE_ACCOUNT_JSON);
} catch {
  console.error("FIREBASE_SERVICE_ACCOUNT_JSON no es un JSON válido.");
  process.exit(1);
}

admin.initializeApp({ credential: admin.credential.cert(credenciales) });
const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;

const app = express();
app.use(cors());
app.use(express.json({ limit: "100kb" }));

const normalizar = (correo) => String(correo || "").trim();
const asyncRoute = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: "Error interno del servidor" });
  });
const fallo = (status, message) => Object.assign(new Error(message), { status });

// ---------- Salud ----------
app.get("/health", (_req, res) => res.json({ ok: true }));

// ---------- Sesión ----------
const intentos = new Map(); // limitador simple en memoria
function limitar(clave) {
  const ahora = Date.now();
  const lista = (intentos.get(clave) || []).filter((t) => ahora - t < 10 * 60 * 1000);
  if (lista.length >= 10) return false;
  lista.push(ahora);
  intentos.set(clave, lista);
  return true;
}

app.post("/api/sesion", asyncRoute(async (req, res) => {
  const correo = normalizar(req.body.correo);
  const clave = String(req.body.clave || "");
  if (!correo || !clave) throw fallo(400, "Correo y clave son obligatorios");
  if (!limitar(`${req.ip}|${correo}`)) throw fallo(429, "Demasiados intentos, espera unos minutos");

  const doc = await db.collection("usuarios").doc(correo).get();
  if (!doc.exists || doc.get("clave") !== clave) throw fallo(401, "Credenciales incorrectas");

  const rol = String(doc.get("rol") || "cliente").toLowerCase();
  const token = jwt.sign({ correo, rol }, JWT_SECRET, { expiresIn: "12h" });
  res.json({
    token,
    usuario: { correo, nombre: doc.get("nombre") || "", apellido: doc.get("apellido") || "", rol },
  });
}));

// ---------- Autenticación ----------
function auth(req, _res, next) {
  const cabecera = req.headers.authorization || "";
  const token = cabecera.startsWith("Bearer ") ? cabecera.slice(7) : null;
  if (!token) return next(fallo(401, "Falta el token"));
  try {
    req.sesion = jwt.verify(token, JWT_SECRET);
  } catch {
    return next(fallo(401, "Token inválido o vencido"));
  }
  if (req.params.correo && normalizar(req.params.correo) !== req.sesion.correo) {
    return next(fallo(403, "No puedes acceder al carrito de otro usuario"));
  }
  next();
}

// ---------- Carrito ----------
const refCarrito = (correo) => db.collection("carritos").doc(correo);

async function carritoCompleto(correo) {
  const doc = await refCarrito(correo).get();
  const items = doc.exists ? doc.get("items") || [] : [];
  if (items.length === 0) return { correo, items: [], total: 0 };

  const libros = await db.getAll(...items.map((i) => db.collection("libros").doc(i.libroId)));
  const detalle = [];
  let total = 0;
  libros.forEach((l, idx) => {
    if (!l.exists) return; // el libro fue eliminado
    const cantidad = items[idx].cantidad;
    const precio = Number(l.get("precio")) || 0;
    total += precio * cantidad;
    detalle.push({
      libroId: l.id,
      titulo: l.get("titulo") || "",
      autor: l.get("autor") || "",
      categoria: l.get("categoria") || "",
      imagen: l.get("imagen") || "",
      precio,
      stock: Number(l.get("stock")) || 0,
      cantidad,
    });
  });
  return { correo, items: detalle, total: Math.round(total * 100) / 100 };
}

const cantidadValida = (n) => Number.isInteger(n) && n >= 0 && n <= 99;

app.get("/api/carrito/:correo", auth, asyncRoute(async (req, res) => {
  res.json(await carritoCompleto(req.sesion.correo));
}));

app.post("/api/carrito/:correo", auth, asyncRoute(async (req, res) => {
  const correo = req.sesion.correo;
  const libroId = String(req.body.libroId || "");
  const cantidad = req.body.cantidad === undefined ? 1 : Number(req.body.cantidad);
  if (!libroId || !cantidadValida(cantidad) || cantidad < 1) throw fallo(400, "libroId o cantidad inválidos");

  await db.runTransaction(async (tx) => {
    const libro = await tx.get(db.collection("libros").doc(libroId));
    if (!libro.exists) throw fallo(404, "El libro no existe");
    const stock = Number(libro.get("stock")) || 0;
    const carrito = await tx.get(refCarrito(correo));
    const items = carrito.exists ? [...(carrito.get("items") || [])] : [];
    const existente = items.find((i) => i.libroId === libroId);
    const nueva = (existente ? existente.cantidad : 0) + cantidad;
    if (nueva > stock) throw fallo(409, "No hay más unidades disponibles");
    if (existente) existente.cantidad = nueva;
    else items.push({ libroId, cantidad });
    tx.set(refCarrito(correo), { items, actualizado: FieldValue.serverTimestamp() });
  });
  res.status(201).json(await carritoCompleto(correo));
}));

app.patch("/api/carrito/:correo/items/:libroId", auth, asyncRoute(async (req, res) => {
  const correo = req.sesion.correo;
  const { libroId } = req.params;
  const cantidad = Number(req.body.cantidad);
  if (!cantidadValida(cantidad)) throw fallo(400, "Cantidad inválida");

  await db.runTransaction(async (tx) => {
    const libro = await tx.get(db.collection("libros").doc(libroId));
    const carrito = await tx.get(refCarrito(correo));
    const items = carrito.exists ? [...(carrito.get("items") || [])] : [];
    const idx = items.findIndex((i) => i.libroId === libroId);
    if (idx < 0) throw fallo(404, "El libro no está en el carrito");
    if (cantidad === 0) {
      items.splice(idx, 1);
    } else {
      if (!libro.exists) throw fallo(404, "El libro no existe");
      if (cantidad > (Number(libro.get("stock")) || 0)) throw fallo(409, "No hay más unidades disponibles");
      items[idx].cantidad = cantidad;
    }
    tx.set(refCarrito(correo), { items, actualizado: FieldValue.serverTimestamp() });
  });
  res.json(await carritoCompleto(correo));
}));

app.delete("/api/carrito/:correo/items/:libroId", auth, asyncRoute(async (req, res) => {
  const correo = req.sesion.correo;
  const { libroId } = req.params;
  await db.runTransaction(async (tx) => {
    const carrito = await tx.get(refCarrito(correo));
    const items = (carrito.exists ? carrito.get("items") || [] : []).filter((i) => i.libroId !== libroId);
    tx.set(refCarrito(correo), { items, actualizado: FieldValue.serverTimestamp() });
  });
  res.json(await carritoCompleto(correo));
}));

// ---------- Checkout (descuenta stock y crea el pedido) ----------
app.post("/api/carrito/:correo/checkout", auth, asyncRoute(async (req, res) => {
  const correo = req.sesion.correo;
  const pedidoRef = db.collection("pedidos").doc();

  const pedido = await db.runTransaction(async (tx) => {
    const carrito = await tx.get(refCarrito(correo));
    const items = carrito.exists ? carrito.get("items") || [] : [];
    if (items.length === 0) throw fallo(400, "El carrito está vacío");

    const refs = items.map((i) => db.collection("libros").doc(i.libroId));
    const libros = await tx.getAll(...refs); // todas las lecturas antes de escribir

    const lineas = [];
    let total = 0;
    libros.forEach((l, idx) => {
      const { cantidad, libroId } = items[idx];
      if (!l.exists) throw fallo(409, `Un libro del carrito ya no existe (${libroId})`);
      const stock = Number(l.get("stock")) || 0;
      if (cantidad > stock) throw fallo(409, `Stock insuficiente para "${l.get("titulo")}"`);
      const precio = Number(l.get("precio")) || 0;
      total += precio * cantidad;
      lineas.push({ libroId, titulo: l.get("titulo") || "", precio, cantidad });
      tx.update(refs[idx], { stock: stock - cantidad });
    });

    const datos = {
      correo,
      items: lineas,
      total: Math.round(total * 100) / 100,
      estado: "pagado",
      creado: FieldValue.serverTimestamp(),
    };
    tx.set(pedidoRef, datos);
    tx.set(refCarrito(correo), { items: [], actualizado: FieldValue.serverTimestamp() });
    return { id: pedidoRef.id, correo, items: lineas, total: datos.total, estado: datos.estado };
  });

  res.status(201).json(pedido);
}));

app.use((_req, res) => res.status(404).json({ error: "Ruta no encontrada" }));
app.use((err, _req, res, _next) => {
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: "Error interno del servidor" });
});

app.listen(PORT, () => console.log(`API escuchando en el puerto ${PORT}`));
