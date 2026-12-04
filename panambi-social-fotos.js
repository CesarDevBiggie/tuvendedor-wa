"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

/**
 * Panambi Social - primera etapa: identificación de publicidades desde
 * "Mensaje a ti mismo" en el WhatsApp del bridge.
 * Publica en Meta solamente mediante #PUBLICAR y habilitación explícita en el backend.
 */
function registrarPanambiSocialFotos(client, opciones = {}) {
  const { axios, apiUrl, internalKey, isReady = () => true, logger = console } = opciones;
  if (process.env.PANAMBI_SOCIAL_ENABLED !== "true") {
    logger.log("[PanambiSocial] Deshabilitado (PANAMBI_SOCIAL_ENABLED != true)");
    return;
  }

  const lotes = new Map();
  const PUBLICACION_ACTIVA = process.env.PANAMBI_META_COMMAND_ENABLED === "true";
  const vistos = new Map();
  const MAX_FOTOS = 20;
  // Almacén privado y persistente: requiere bind mount /app/panambi-social-media.
  // No contiene un publicador ni expone URLs de las fotografías.
  const MEDIA_DIR = process.env.PANAMBI_SOCIAL_MEDIA_DIR || "/app/panambi-social-media";
  const EXTENSIONES = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
  const carpetaLista = fs.mkdir(MEDIA_DIR, { recursive: true, mode: 0o700 });

  async function guardarFlyer(media, mime) {
    await carpetaLista;
    const nombre = `${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID()}${EXTENSIONES[mime]}`;
    const archivo = path.join(MEDIA_DIR, nombre);
    // Guarda los bytes del archivo recibido de WhatsApp, sin alterar colores ni texto.
    const bytes = Buffer.from(media.data, "base64");
    await fs.writeFile(archivo, bytes, { flag: "wx", mode: 0o600 });
    return { archivo, nombre, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
  }

  async function guardarRegistro(foto) {
    await carpetaLista;
    const registro = path.join(MEDIA_DIR, `${foto.flyer.nombre}.json`);
    const contenido = {
      nombreFlyer: foto.flyer.nombre,
      sha256: foto.flyer.sha256,
      tipoImagen: foto.flyer.mime,
      fecha: new Date().toISOString(),
      encontrada: foto.encontrada,
      idModelo: foto.idModelo,
      marca: foto.marca,
      modelo: foto.modelo,
      textoPublicacion: foto.textoPublicacion || null,
      estado: foto.encontrada && foto.textoPublicacion ? "BORRADOR_PENDIENTE_APROBACION" : "REVISION",
      publicado: false,
    };
    await fs.writeFile(registro, JSON.stringify(contenido, null, 2), { flag: "wx", mode: 0o600 });
  }

  async function actualizarRegistro(foto, estado, resultados = null) {
    const registro = path.join(MEDIA_DIR, `${foto.flyer.nombre}.json`);
    const contenido = JSON.parse(await fs.readFile(registro, "utf8"));
    contenido.estado = estado;
    contenido.publicado = estado === "PUBLICADO";
    // Mantener registro correcto después de #MODELO / #REINTENTAR.
    contenido.encontrada = foto.encontrada;
    contenido.idModelo = foto.idModelo;
    contenido.marca = foto.marca;
    contenido.modelo = foto.modelo;
    contenido.textoPublicacion = foto.textoPublicacion || null;
    contenido.motivo = foto.motivo || null;
    contenido.revisionManual = foto.revisionManual === true;
    if (resultados) contenido.resultadosMeta = resultados;
    await fs.writeFile(registro, JSON.stringify(contenido, null, 2), { mode: 0o600 });
  }

  const MAX_BASE64 = 10_000_000;
  const DURACION_MS = 3 * 60 * 60 * 1000; // Lote de hasta 20 fotos: CPU puede tardar varios minutos.
  const INICIO_MS = Date.now();
  const digitos = (s) => String(s || "").replace(/\D/g, "");
  const telefonoPropio = () => digitos(client.info?.wid?.user);
  const propio = () => String(client.info?.wid?._serialized || "");

  // WhatsApp Web puede representar el chat propio como @c.us o @lid.
  // Para evitar órdenes hacia clientes, exigimos que sea un mensaje
  // enviado por nuestra sesión Y destinado a nuestro propio chat.
  async function esChatPropio(msg) {
    if (msg?.fromMe !== true || !client.info?.wid) return false;

    const identidad = propio();
    const numero = telefonoPropio();
    const destino = String(msg.to || "");
    const remoto = String(msg.id?.remote || "");
    const origen = String(msg.from || "");

    const coincideNumero = (id) => {
      const [usuario, dominio] = String(id).split("@");
      return Boolean(
        numero && usuario &&
        (dominio === "c.us" || dominio === "s.whatsapp.net") &&
        digitos(usuario) === numero
      );
    };
    const coincide = (id) => Boolean(id) && (id === identidad || coincideNumero(id));

    // Identidad clásica, usada en algunas versiones de WhatsApp Web.
    if (destino && coincide(destino)) return true;
    if (!destino && remoto && coincide(remoto)) return true;

    // Un chat consigo mismo puede estar identificado como @lid.
    // Una igualdad estricta entre remitente y destinatario, más
    // fromMe=true, excluye los chats dirigidos a otros contactos.
    if (origen && destino && origen === destino) return true;
    if (!destino && origen && remoto && origen === remoto) return true;

    // Si WhatsApp usa IDs diferentes (@c.us / @lid), verificar
    // que el DESTINATARIO sea el contacto propio antes de autorizar.
    if (destino && typeof client.getContactById === "function") {
      try {
        const contacto = await client.getContactById(destino);
        if (contacto?.isMe === true) return true;
      } catch (error) {
        logger.warn("[PanambiSocial] No se pudo validar destino de chat propio:", error?.message);
      }
    }
    return false; // Siempre falla cerrado si no logramos verificar.
  }

  const comandoSocial = texto => /^#(?:PUBLICARMOTOS|RESUMEN|SIMULAR|PUBLICAR|CANCELAR|QUITAR|MODELO|REINTENTAR)(?:\s|$)/i.test(texto);

  function nuevoLote(modo, inicio) {
    return { modo, inicio, fotos: [], ocupado: false, resumido: false,
      publicando: false, ejecutado: false, varianteInicial: crypto.randomInt(10) };
  }

  async function diagnosticarComando(msg) {
    const texto = String(msg?.body || "").trim();
    if (!comandoSocial(texto)) return;
    const presente = (valor) => Boolean(String(valor || ""));
    logger.log("[PanambiSocial] Comando observado:", {
      comando: texto.toUpperCase(),
      fromMe: msg.fromMe === true,
      tipo: msg.type,
      haySesion: Boolean(client.info?.wid),
      hayDestino: presente(msg.to),
      hayRemoto: presente(msg.id?.remote),
      chatPropio: await esChatPropio(msg),
      listo: Boolean(isReady()),
    });
  }

  async function avisar(texto) {
    if (!isReady()) return;
    await client.sendMessage(propio(), `Panambi Social: ${texto}`);
  }

  function registrarVisto(id) {
    const ahora = Date.now();
    for (const [clave, instante] of vistos) {
      if (ahora - instante > DURACION_MS) vistos.delete(clave);
    }
    if (!id || vistos.has(id)) return false;
    vistos.set(id, ahora);
    return true;
  }

  // Acceso tolerante a serializacion camelCase/PascalCase sin alterar el contrato.
  const campo = (objeto, camel, pascal) => objeto && typeof objeto === "object"
    ? (objeto[camel] ?? objeto[pascal]) : undefined;

  function formatoGuaranies(valor) {
    if (valor === null || valor === undefined || valor === "") return "No disponible";
    const numero = Number(valor);
    if (!Number.isFinite(numero) || numero < 0) return "No disponible";
    return Math.round(numero).toLocaleString("es-PY");
  }

  function anuncioParaWhatsApp(datos, indice, maximo) {
    const borrador = campo(datos, "borradorComercial", "BorradorComercial");
    const textoPublico = campo(borrador, "textoCompleto", "TextoCompleto");
    const textoWhatsApp = campo(borrador, "textoWhatsApp", "TextoWhatsApp");
    const texto = typeof textoWhatsApp === "string" && textoWhatsApp.trim()
      ? textoWhatsApp : textoPublico;
    if (typeof texto !== "string" || !texto.trim()) {
      return `⚠️ Foto ${indice}/${maximo}: no hay oferta comercial completa para preparar el anuncio. El flyer se guardó para revisión.`;
    }
    // El texto comercial ya lo construyó el backend con precios del catálogo.
    // IDs, diagnósticos, confianza y comparaciones quedan fuera del anuncio.
    return `📸 PUBLICACIÓN ${indice}/${maximo} — VISTA PREVIA\n\n${texto.trim()}\n\n🖼️ Imagen: flyer original recibido.\n📝 Borrador pendiente de tu aprobación. No se publicó nada.`;
  }

  function esPublicable(foto) {
    return foto.encontrada === true && !foto.excluida &&
      typeof foto.textoPublicacion === "string" &&
      foto.textoPublicacion.trim().length > 0 &&
      foto.textoPublicacion.length <= 2200 &&
      foto.flyer?.mime === "image/jpeg";
  }

  function resumen(lote) {
    if (!lote.fotos.length) return "Todavía no recibí imágenes. Enviá publicidades de motos.";
    const lineas = lote.fotos.map((f, i) =>
      `${i + 1}. ${esPublicable(f) ? "✅" : "⚠️"} ${[f.marca, f.modelo].filter(Boolean).join(" ") || f.posibleModelo || "Pendiente"} — ${f.excluida ? "excluida" : esPublicable(f) ? (f.revisionManual ? "corregida manualmente, revisar flyer" : "lista") : "omitida: requiere revisión"}`
    );
    const validas = lote.fotos.filter(esPublicable).length;
    return `Resumen de ${lote.fotos.length} flyer(s): ${validas} listas, ${lote.fotos.length - validas} omitidas.\n${lineas.join("\n")}\n\nLas imágenes no reconocidas NO bloquean la publicación. Opciones: #MODELO 3 KENTON BRAVO 150, #REINTENTAR 3 o #QUITAR 2,5.\nLos flyers originales y borradores están guardados. No se publicó nada.\n⚠️ Revisá manualmente precios y cuotas impresos en los flyers; esa comparación no está automatizada.\n${PUBLICACION_ACTIVA ? "Probá #SIMULAR. Para aprobar los importes y publicar definitivamente, enviá #PUBLICAR." : "Publicación WhatsApp todavía deshabilitada."}`.slice(0, 3400);
  }

  // Mismo contrato JSON para reconocimiento, reintento y confirmación manual.
  function extraerFoto(datos, flyer) {
      const encontrada = datos.encontrada === true || datos.Encontrada === true;
      // Los nombres vienen del DTO real de identificar-foto (camelCase por ASP.NET).
      // La imagen NO tiene cuotas extraidas aun: no afirmar coincidencia con el flyer.
      const comercial = campo(datos, "datosComerciales", "DatosComerciales");
      const validacion = campo(datos, "validacionComercial", "ValidacionComercial");
      const financiacion = campo(comercial, "financiacion", "Financiacion");
      const planes = campo(financiacion, "planes", "Planes");
      const marcaDetectada = campo(datos, "marcaDetectada", "MarcaDetectada") ||
        campo(campo(datos, "reconocimiento", "Reconocimiento"), "marcaDetectada", "MarcaDetectada");
      const modeloDetectado = campo(datos, "modeloDetectado", "ModeloDetectado") ||
        campo(campo(datos, "reconocimiento", "Reconocimiento"), "modeloDetectado", "ModeloDetectado");
      const borrador = campo(datos, "borradorComercial", "BorradorComercial");
      const textoPublicacion = campo(borrador, "textoCompleto", "TextoCompleto");
      const foto = {
        flyer,
        textoPublicacion: typeof textoPublicacion === "string" ? textoPublicacion : null,
        encontrada,
        marca: campo(datos, "marca", "Marca") || "",
        modelo: campo(datos, "modelo", "Modelo") || "",
        idModelo: campo(datos, "idModelo", "IdModelo") ?? null,
        motivo: campo(datos, "motivo", "Motivo") || "Revisión requerida",
        posibleModelo: campo(datos, "posibleModelo", "PosibleModelo") ||
          [marcaDetectada, modeloDetectado].filter(Boolean).join(" "),
        precioPublico: campo(comercial, "precioPublico", "PrecioPublico"),
        requiereRevision: !comercial ||
          campo(validacion, "datosVerificados", "DatosVerificados") !== true ||
          campo(validacion, "cuotaDeImagenVerificada", "CuotaDeImagenVerificada") !== true,
      };
    return foto;
  }

  async function reanalizarFoto(fotoAnterior, numero, plantillaIndice, modeloConfirmado = null) {
    if (!fotoAnterior.flyer?.archivo) throw new Error("No existe archivo original para reanalizar");
    const bytes = await fs.readFile(fotoAnterior.flyer.archivo);
    if (bytes.toString("base64").length > MAX_BASE64) throw new Error("Archivo supera tamaño permitido");
    const headers = { "Content-Type": "application/json", "X-TuVendedor-Internal-Key": internalKey };
    const respuesta = await axios.post(`${String(apiUrl).replace(/\/$/, "")}/api/internal/panambi-social/identificar-foto`, {
      numeroWhatsapp: numero, mediaMimeType: fotoAnterior.flyer.mime,
      mediaBase64: bytes.toString("base64"), plantillaIndice, modeloConfirmado
    }, { headers, timeout: 270000, maxBodyLength: 12_000_000, maxContentLength: 2_000_000 });
    const datos = respuesta.data?.data || respuesta.data?.Data;
    if (!datos) throw new Error("Sin respuesta de identificación");
    const foto = extraerFoto(datos, fotoAnterior.flyer);
    foto.revisionManual = Boolean(modeloConfirmado);
    if (!foto.encontrada || !foto.textoPublicacion) {
      throw new Error(foto.motivo || "Modelo no identificado o sin oferta verificada");
    }
    return foto;
  }

  async function procesar(msg, descargaAnticipada = null) {
    await diagnosticarComando(msg);
    if (!isReady() || !(await esChatPropio(msg))) return;
    if (Number(msg.timestamp || 0) * 1000 < INICIO_MS - 5000) return;
    if (!registrarVisto(String(msg.id?._serialized || ""))) return;
    const ahora = Date.now();
    const numero = telefonoPropio();
    if (numero.length < 9) {
      logger.warn("[PanambiSocial] No se pudo obtener el número de la sesión; se ignora comando.");
      return;
    }
    const texto = String(msg.body || "").trim();
    let lote = lotes.get(numero);

    const esComando = msg.type === "chat" && comandoSocial(texto);
    if (msg.type !== "image" && !esComando) return;

    if (lote && ahora - lote.inicio > DURACION_MS) {
      lotes.delete(numero);
      lote = null;
      await avisar("La publicación anterior venció (3 horas). No se enviarán borradores vencidos.");
    }
    if (/^#PUBLICARMOTOS$/i.test(texto) && msg.type === "chat") {
      if (lote && !lote.ejecutado) {
        if (lote.modo === "LOTE") {
          await avisar("Ya tenés un lote activo. Enviá flyers o consultá #RESUMEN.");
        } else {
          await avisar("Tenés un flyer individual pendiente. Usá #PUBLICAR o #CANCELAR antes de iniciar un lote.");
        }
        return;
      }
      lote = nuevoLote("LOTE", ahora);
      lotes.set(numero, lote);
      await avisar("Modo reconocimiento ACTIVADO. Podés enviar hasta 20 fotos juntas; las procesaré una por una sin saturar Ollama. Las no reconocidas se omiten y NO bloquean las válidas. Al finalizar, #RESUMEN, #SIMULAR y #PUBLICAR.");
      return;
    }
    if (msg.type === "image") {
      if (!lote || lote.ejecutado) {
        lote = nuevoLote("INDIVIDUAL", ahora);
        lotes.set(numero, lote);
      } else if (lote.modo === "INDIVIDUAL" && lote.fotos.length) {
        await avisar("Tenés un flyer individual pendiente. Usá #PUBLICAR o #CANCELAR antes de enviar otro. Para varias fotos, iniciá #PUBLICARMOTOS.");
        return;
      }
    }
    if (!lote) {
      await avisar("No tenés publicaciones pendientes. Enviá un flyer directamente o #PUBLICARMOTOS para iniciar un lote.");
      return;
    }
    if (/^#CANCELAR$/i.test(texto) && msg.type === "chat") {
      if (lote.ocupado || lote.publicando) { await avisar("Hay una operación en curso. Reintentá #CANCELAR."); return; }
      if (lote.ejecutado) { await avisar("Esta publicación ya fue procesada. Cancelar no elimina posteos de las redes."); return; }
      lotes.delete(numero);
      await avisar("Publicación pendiente cancelada. No se enviará a las redes.");
      return;
    }
    const quitar = texto.match(/^#QUITAR\s+([\d,\s]+)$/i);
    if (quitar && msg.type === "chat") {
      if (lote.ocupado || lote.publicando || lote.ejecutado) {
        await avisar("El lote está ocupado o ya se publicó; no puedo modificarlo."); return;
      }
      const numeros = [...new Set(quitar[1].split(/[\s,]+/).filter(Boolean).map(Number))];
      if (!numeros.length || numeros.some(i => !Number.isInteger(i) || i < 1 || i > lote.fotos.length)) {
        await avisar("Número inválido. Revisá #RESUMEN. Ejemplo: #QUITAR 2,5."); return;
      }
      for (const i of numeros) {
        const foto = lote.fotos[i - 1];
        foto.excluida = true;
        if (foto.flyer) await actualizarRegistro(foto, "EXCLUIDA_POR_USUARIO");
      }
      lote.resumido = false;
      await avisar(`Excluidas: ${numeros.join(", ")}. Enviá #RESUMEN para validar el lote.`);
      return;
    }
    const corregir = texto.match(/^#MODELO\s+(\d{1,2})\s+(.{3,120})$/i);
    const reintentar = texto.match(/^#REINTENTAR\s+(\d{1,2})$/i);
    if ((corregir || reintentar) && msg.type === "chat") {
      if (lote.ocupado || lote.publicando || lote.ejecutado) {
        await avisar("El lote está ocupado o ya se publicó. No puedo modificarlo."); return;
      }
      const indice = Number((corregir || reintentar)[1]);
      if (!Number.isInteger(indice) || indice < 1 || indice > lote.fotos.length) {
        await avisar("Foto inexistente. Consultá #RESUMEN."); return;
      }
      const anterior = lote.fotos[indice - 1];
      if (anterior.excluida) { await avisar("Foto excluida. No se puede corregir."); return; }
      if (lote.fotos.some(f => f === anterior && !f.flyer?.archivo)) {
        await avisar("No se conservó el archivo original de esta foto."); return;
      }
      lote.ocupado = true;
      try {
        const modelo = corregir ? corregir[2].trim() : null;
        const nueva = await reanalizarFoto(anterior, numero,
          (lote.varianteInicial + indice - 1) % 10, modelo);
        await actualizarRegistro(nueva, modelo ? "CORREGIDA_MANUAL_PENDIENTE_APROBACION" : "REANALIZADA_PENDIENTE_APROBACION");
        lote.fotos[indice - 1] = nueva;
        lote.resumido = false;
        if (lote.modo === "INDIVIDUAL") await avisar(`Texto corregido para redes:\n${nueva.textoPublicacion}`);
        await avisar(`✅ Foto ${indice}: ${[nueva.marca, nueva.modelo].filter(Boolean).join(" ")} — ${modelo ? "corregida desde catálogo" : "reanalizada"}. Revisá el flyer, su precio y cuotas impresas; enviá #RESUMEN y #SIMULAR antes de publicar.`);
      } catch (error) {
        logger.warn("[PanambiSocial] Corrección sin aplicar:", error?.response?.status || error?.message);
        await avisar(`⚠️ Foto ${indice}: no pude validar el modelo solicitado. Se conserva sin cambios. Usá el nombre exacto del catálogo o #QUITAR.`);
      } finally {
        lote.ocupado = false;
      }
      return;
    }
    if (/^#RESUMEN$/i.test(texto) && msg.type === "chat") {
      await avisar(resumen(lote));
      lote.resumido = true;
      return;
    }
    if (/^#(?:SIMULAR|PUBLICAR)$/i.test(texto) && msg.type === "chat") {
      const simulacion = /^#SIMULAR$/i.test(texto);
      if (!PUBLICACION_ACTIVA) { await avisar("Publicador deshabilitado en el bridge. No se publicó nada."); return; }
      if (lote.ocupado || lote.publicando) { await avisar("El lote está ocupado; no se envió otra publicación."); return; }
      if (lote.ejecutado) { await avisar("Esta publicación ya fue procesada. No la repetiré. Enviá otro flyer o iniciá #PUBLICARMOTOS."); return; }
      if (!lote.resumido) { await avisar("Primero revisá el lote mediante #RESUMEN. No se publicó nada."); return; }
      const publicables = lote.fotos.map((foto, indice) => ({ foto, indice: indice + 1 })).filter(x => esPublicable(x.foto));
      if (!publicables.length) {
        await avisar("No hay fotos válidas en este lote. Ninguna publicación fue enviada.");
        return;
      }
      if (publicables.length !== lote.fotos.length) {
        await avisar(`Se omitirán ${lote.fotos.length - publicables.length} foto(s) no válidas. Continuaré con ${publicables.length} confirmadas.`);
      }
      lote.publicando = true;
      if (!simulacion) lote.ejecutado = true; // Bloquear repeticiones, incluso cuando falle Meta.
      try {
        for (const { foto, indice } of publicables) {
          try {
          // Reservar la operación en disco antes de contactar servicios externos.
          if (!simulacion) await actualizarRegistro(foto, "PUBLICACION_INICIADA_VERIFICAR_SI_FALLA");
          if (foto.flyer.mime !== "image/jpeg") {
            if (!simulacion) await actualizarRegistro(foto, "ERROR_FORMATO_JPEG_REQUERIDO");
            await avisar(`❌ Flyer ${indice}: Instagram requiere JPEG. No se publicó esta imagen.`);
            continue;
          }
          const bytes = await fs.readFile(foto.flyer.archivo);
          const headers = { "X-TuVendedor-Internal-Key": internalKey, "Content-Type": "application/json" };
          const base = String(apiUrl).replace(/\/$/, "");
          const media = await axios.post(`${base}/api/internal/panambi-social/media`, {
            numeroWhatsapp: numero, mediaBase64: bytes.toString("base64")
          }, { headers, timeout: 45000, maxBodyLength: 11_000_000 });
          const imagenUrl = media.data?.imagenUrl;
          if (!imagenUrl) throw new Error("El backend no devolvió URL pública del flyer.");
          const respuesta = await axios.post(`${base}/api/internal/panambi-social/publicar-meta`, {
            numeroWhatsapp: numero, imagenUrl, texto: foto.textoPublicacion,
            facebook: true, instagram: true, simulacion, confirmacion: simulacion ? "" : "PUBLICAR"
          }, { headers, timeout: 120000 });
          const resultados = respuesta.data?.resultados || [];
          const estado = resultados.length === 2 && resultados.every(r => r.exito === true) ? "PUBLICADO" : "PARCIAL_VERIFICAR";
          if (!simulacion) await actualizarRegistro(foto, estado, resultados);
          await avisar(simulacion ? `🧪 Simulación ${indice}/${lote.fotos.length}: el backend aceptó el borrador. No se publicó nada. URL del flyer: ${imagenUrl}` : `Flyer ${indice}/${lote.fotos.length}: ${resultados.map(r => `${r.red}: ${r.exito ? "✅ publicado" : "❌ error"}${r.idPublicacion ? ` (${r.idPublicacion})` : ""}`).join(" | ") || "Sin resultados"}.`);
          } catch (error) {
            logger.error("[PanambiSocial] Error publicando flyer; no se reintentará automáticamente:", indice, error?.response?.status || error?.message);
            // Puede haber un éxito parcial: mantener bloqueado el lote para impedir duplicados.
            if (!simulacion) {
              try { await actualizarRegistro(foto, "ERROR_VERIFICAR_META_ANTES_DE_REINTENTAR"); }
              catch (registroError) { logger.error("[PanambiSocial] Error guardando estado:", registroError?.message); }
            }
            await avisar(`⚠️ Flyer ${indice}: falló el envío; comprobá ambas redes antes de intentar de nuevo. Continuaré con los otros flyers válidos.`);
          }
        }
      } finally {
        lote.publicando = false;
      }
      return;
    }
    if (msg.type !== "image") {
      await avisar("Comando incompleto. Consultá #RESUMEN o usá #MODELO 1 NOMBRE, #REINTENTAR 1, #QUITAR 1, #SIMULAR, #PUBLICAR o #CANCELAR.");
      return;
    }
    if (lote.fotos.length >= MAX_FOTOS) {
      await avisar(`Límite de ${MAX_FOTOS} imágenes por lote. Enviá #RESUMEN.`);
      return;
    }
    lote.ocupado = true;
    let flyerGuardado = null;
    try {
      if (!internalKey || !apiUrl) throw new Error("API interna no configurada");
      const media = descargaAnticipada ? await descargaAnticipada : await msg.downloadMedia();
      if (!media?.data) throw new Error("WhatsApp no entregó el archivo de imagen");
      const mime = String(media.mimetype || "").split(";")[0].toLowerCase();
      if (!["image/jpeg", "image/png", "image/webp"].includes(mime)) {
        await avisar("Formato de imagen no admitido. Usá JPG, PNG o WEBP.");
        return;
      }
      if (media.data.length > MAX_BASE64) {
        await avisar("Imagen demasiado grande. Enviá una versión de menor tamaño.");
        return;
      }
      // La imagen se conserva antes del análisis, incluso si Ollama falla.
      const flyer = await guardarFlyer(media, mime);
      flyerGuardado = { ...flyer, mime };
      const response = await axios.post(
        `${String(apiUrl).replace(/\/$/, "")}/api/internal/panambi-social/identificar-foto`,
        { numeroWhatsapp: numero, mediaMimeType: mime, mediaBase64: media.data, plantillaIndice: (lote.varianteInicial + lote.fotos.length) % 10 },
        {
          headers: {
            "Content-Type": "application/json",
            "X-TuVendedor-Internal-Key": internalKey,
          },
          timeout: 270000,
          maxBodyLength: 12_000_000,
          maxContentLength: 2_000_000,
        }
      );
      const datos = response.data?.data || response.data?.Data;
      if (!datos) throw new Error("API no devolvió datos de identificación");
      const foto = extraerFoto(datos, { ...flyer, mime });
      await guardarRegistro(foto);
      lote.fotos.push(foto);
      lote.resumido = false;
      const numeroFoto = lote.fotos.length;
      const total = lote.modo === "INDIVIDUAL" ? 1 : MAX_FOTOS;
      await avisar(foto.encontrada
        ? anuncioParaWhatsApp(datos, numeroFoto, total)
        : `⚠️ Foto ${numeroFoto}/${total}: ${foto.posibleModelo || "Modelo no identificado"}\n${foto.motivo}. No asigné otra moto por parecido. No se publicó nada.`);
      if (lote.modo === "INDIVIDUAL" && esPublicable(foto)) {
        // Mostrar el texto exacto que se enviará a Meta antes de autorizar.
        await avisar(`Texto para redes:\n${foto.textoPublicacion}\n\nRevisá el flyer, precios y cuotas. #PUBLICAR para aprobar, #SIMULAR para probar o #CANCELAR.`);
        lote.resumido = true;
      } else if (lote.modo === "INDIVIDUAL") {
        await avisar("El flyer requiere revisión. Consultá #RESUMEN, #MODELO 1 NOMBRE, #REINTENTAR 1 o #CANCELAR.");
      }
    } catch (error) {
      const status = error?.response?.status;
      logger.error("[PanambiSocial] Error identificando imagen:", status || error?.code || error?.message);
      const detalle = status === 403 ? "Número propio no autorizado en PanambiSocial:AllowedPhones del backend." :
        status === 401 ? "La clave interna del bridge no coincide con la API." :
        "Fallo de identificación (Ollama o API). Revisá logs; no se publicó nada.";
      if (flyerGuardado && !lote.fotos.some(f => f.flyer?.nombre === flyerGuardado.nombre)) {
        logger.warn("[PanambiSocial] Flyer conservado para revisión:", flyerGuardado.nombre);
        // Mantener una entrada inválida en el lote: se informa en #RESUMEN,
        // pero nunca bloquea los flyers que sí se identificaron.
        const fotoFallida = { flyer: flyerGuardado,
          encontrada: false, motivo: detalle, posibleModelo: "No identificado", textoPublicacion: null };
        try {
          await guardarRegistro(fotoFallida);
          lote.fotos.push(fotoFallida);
          lote.resumido = false;
        } catch (registroError) {
          logger.error("[PanambiSocial] No se pudo registrar flyer fallido:", registroError?.message);
        }
      }
      await avisar(`❌ ${detalle}${lote.modo === "LOTE" ? " El resto del lote continúa normalmente." : " Consultá #RESUMEN o #CANCELAR."}`);
    } finally {
      lote.ocupado = false;
    }
  }

  // Los álbumes de WhatsApp Web llegan como varios mensajes. Cola FIFO
  // sin inferencias paralelas: los comandos #RESUMEN y #PUBLICAR esperan
  // también a que terminen todas las fotos recibidas anteriormente.
  let cola = Promise.resolve();
  let pendientes = 0;
  client.on("message_create", (msg) => {
    if (msg?.fromMe !== true || (msg.type !== "image" &&
        !(msg.type === "chat" && comandoSocial(String(msg.body || "").trim())))) return;
    // Cota de memoria: no acumular descargas ilimitadas cuando Ollama tarda.
    if (pendientes >= MAX_FOTOS + 8) {
      logger.warn("[PanambiSocial] Cola llena, se ignora mensaje excedente");
      return;
    }
    pendientes++;
    // Descarga anticipada para evitar que WhatsApp Web descargue el mismo
    // mensaje mucho después. Sin llamadas concurrentes a Ollama.
    const descarga = msg?.type === "image" && msg?.fromMe === true
      ? Promise.resolve().then(() => msg.downloadMedia()).catch(error => {
          logger.warn("[PanambiSocial] No se pudo descargar flyer:", error?.message);
          return null;
        })
      : null;
    cola = cola.then(() => procesar(msg, descarga)).catch((error) => {
      logger.error("[PanambiSocial] Error inesperado:", error?.message || String(error));
    }).finally(() => { pendientes--; });
    return cola; // Permite esperar el procesamiento en pruebas sin alterar EventEmitter.
  });
  logger.log("[PanambiSocial] Listener preparado. Publicación por comando:", PUBLICACION_ACTIVA);
}

module.exports = { registrarPanambiSocialFotos };
