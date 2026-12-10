const fs = require("fs");
const path = require("path");

// Módulo aislado: no utiliza ni recorta la deduplicación de motos.
function registrarSeguimientoInmobiliarioRoutes({ app, client, internalKey, isReady, hayPendiente, resolverLid, archivoDedupe }) {
  const archivo = archivoDedupe || path.resolve(process.cwd(), ".wwebjs_auth", "tuvendedor-followup-inmobiliaria-sent.json");
  const enviados = new Map();
  let almacenamientoValido = true;
  try {
    if (fs.existsSync(archivo)) {
      const datos = JSON.parse(fs.readFileSync(archivo, "utf8"));
      if (!Array.isArray(datos)) throw new Error("Formato inválido");
      for (const x of datos) {
        if (!Number.isSafeInteger(x.idEnvio) || x.idEnvio < 4000000000000000 || x.idEnvio > 4999999999999999) throw new Error("ID inválido");
        enviados.set(x.idEnvio, x);
      }
    }
  } catch (error) {
    almacenamientoValido = false;
    console.error("[SeguimientoInmobiliario] Deduplicación no disponible:", error?.message);
  }
  const enProceso = new Set();
  const normal = (s) => String(s || "").replace(/\r\n/g, "\n").trim();
  // Comparar únicamente diferencias de transporte, no palabras ni opciones.
  const contexto = (s) => normal(s).normalize("NFC").replace(/\r/g, "\n")
    .replace(/\u00a0/g, " ").replace(/[ \t]+(?=\n|$)/g, "").trim();
  const idChat = (x) => x?._serialized || x?.id?._serialized || null;
  const guardar = () => {
    fs.mkdirSync(path.dirname(archivo), { recursive: true });
    const temp = `${archivo}.tmp`;
    fs.writeFileSync(temp, JSON.stringify([...enviados.values()]), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, archivo);
  };
  app.post("/crm/enviar-seguimiento-inmobiliario", async (req, res) => {
    const rechazar = (status, message) => res.status(status).json({ success: false, noEnviado: true, message });
    if (!internalKey || String(req.headers["x-tuvendedor-internal-key"] || "") !== internalKey) return rechazar(401, "No autorizado.");
    const id = req.body?.idEnvio;
    const telefono = String(req.body?.telefono || "");
    const identificador = String(req.body?.identificador || "");
    const mensaje = normal(req.body?.mensaje);
    const esperado = normal(req.body?.esperado);
    if (!Number.isSafeInteger(id) || id < 4000000000000000 || id > 4999999999999999 || !/^5959\d{8}$/.test(telefono) || !/^\d{8,20}$/.test(identificador) || !mensaje || mensaje.length > 1000 || !esperado || esperado.length > 10000)
      return rechazar(400, "Datos de seguimiento inmobiliario inválidos.");
    if (!almacenamientoValido) return rechazar(503, "La deduplicación inmobiliaria necesita revisión.");
    if (enviados.has(id)) {
      const previo = enviados.get(id);
      if (previo.estado !== "ENVIADO") return res.status(409).json({ success: false, message: "Intento previo sin confirmación; no se repite." });
      return res.json({ success: true, duplicate: true, messageId: previo.messageId || null });
    }
    if (enProceso.has(id)) return res.status(409).json({ success: false, message: "Envío en curso; no se repite." });
    if (!isReady()) return rechazar(503, "Canal WhatsApp no disponible.");
    enProceso.add(id);
    let intento = false;
    try {
      if (hayPendiente(telefono, identificador)) return rechazar(409, "Hay una conversación entrante en curso.");
      const numero = await client.getNumberId(telefono);
      const destino = idChat(numero);
      if (!destino) return rechazar(404, "No se pudo verificar el número de WhatsApp.");
      // Si la conversación original era LID, verificar su relación con el teléfono
      // antes de utilizarla. Nunca se manda a un LID sin comprobación.
      const candidatos = [destino];
      if (identificador !== telefono && typeof resolverLid === "function") {
        const lid = `${identificador}@lid`;
        const verificado = await resolverLid(lid);
        if (verificado === telefono && !candidatos.includes(lid)) candidatos.unshift(lid);
      }
      // Un LID verificado identifica el chat original; no usar un chat alternativo
      // para eludir una respuesta nueva en ese chat.
      if (candidatos.length > 1) candidatos.splice(1);
      let chatDestino = null;
      let contextoId = null;
      const motivos = [];
      for (const chatId of candidatos) {
        if (hayPendiente(telefono, identificador, chatId)) return rechazar(409, "El cliente está siendo atendido.");
        try {
          const chat = await client.getChatById(chatId);
          if (!chat || chat.isGroup) { motivos.push("chat_no_disponible"); continue; }
          const mensajes = await chat.fetchMessages({ limit: 1 });
          const ultimo = mensajes[mensajes.length - 1];
          // Evita enviar sobre un chat que ya recibió una respuesta del cliente,
          // intervención humana o mensaje distinto del que esperaba el backend.
          if (!ultimo) motivos.push("chat_sin_mensajes");
          else if (ultimo.fromMe !== true) motivos.push("ultimo_mensaje_entrante");
          else if (contexto(ultimo.body) !== contexto(esperado)) {
            motivos.push(`texto_distinto (real=${contexto(ultimo.body).length}, esperado=${contexto(esperado).length})`);
          } else {
            chatDestino = chatId;
            contextoId = idChat(ultimo);
            break;
          }
        } catch (error) {
          motivos.push(`lectura_fallida (${error?.name || "Error"})`);
        }
      }
      if (!chatDestino) {
        console.warn("[SeguimientoInmobiliario] Contexto rechazado", id, motivos.join("; "));
        return rechazar(409, "Contexto no verificable: " + (motivos.join("; ") || "chat no encontrado"));
      }
      // Segunda lectura justo antes de reservar: no buscar coincidencias antiguas.
      const chatActual = await client.getChatById(chatDestino);
      const recientes = await chatActual.fetchMessages({ limit: 1 });
      const actual = recientes[recientes.length - 1];
      if (!actual || actual.fromMe !== true || contexto(actual.body) !== contexto(esperado) ||
          (contextoId && idChat(actual) !== contextoId)) {
        console.warn("[SeguimientoInmobiliario] Contexto cambió antes del envío", id);
        return rechazar(409, "La conversación cambió antes del envío.");
      }
      if (!isReady() || hayPendiente(telefono, identificador, chatDestino)) return rechazar(409, "La atención cambió antes del envío.");
      // Reservar durablemente antes de llamar a WhatsApp. Si el proceso cae,
      // el intento queda sin confirmar y no se reenvía automáticamente.
      enviados.set(id, { idEnvio: id, estado: "PROCESANDO", fecha: new Date().toISOString() });
      try { guardar(); } catch (error) { almacenamientoValido = false; return rechazar(503, "No se pudo reservar el envío de manera segura."); }
      intento = true;
      const resultado = await client.sendMessage(chatDestino, mensaje);
      const messageId = resultado?.id?._serialized || resultado?.id?.id || null;
      enviados.set(id, { idEnvio: id, estado: "ENVIADO", messageId, fecha: new Date().toISOString() });
      try { guardar(); } catch (error) { almacenamientoValido = false; console.error("[SeguimientoInmobiliario] No se pudo confirmar la reserva en disco:", error?.message); }
      return res.json({ success: true, messageId });
    } catch (error) {
      console.error("[SeguimientoInmobiliario]", error?.message || String(error));
      if (!intento) return rechazar(503, "No se pudo verificar la conversación antes del envío.");
      return res.status(500).json({ success: false, message: "Entrega no confirmada; revisar antes de reintentar." });
    } finally { enProceso.delete(id); }
  });
}
module.exports = { registrarSeguimientoInmobiliarioRoutes };
