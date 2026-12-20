# LibrosApp API

Rutas (todas menos /health y /api/sesion requieren `Authorization: Bearer <token>`):

- GET  /health
- POST /api/sesion                              body: { correo, clave }  -> { token, usuario }
- GET  /api/carrito/{correo}
- POST /api/carrito/{correo}                    body: { libroId, cantidad? }
- PATCH /api/carrito/{correo}/items/{libroId}   body: { cantidad }  (0 = quitar)
- DELETE /api/carrito/{correo}/items/{libroId}
- POST /api/carrito/{correo}/checkout           descuenta stock y crea el pedido

## Render
- Root Directory: backend (si subes todo el proyecto) o vacío si el repo es solo esta carpeta
- Build Command: npm install
- Start Command: npm start
- Variables: JWT_SECRET, FIREBASE_SERVICE_ACCOUNT_JSON
