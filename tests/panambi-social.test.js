"use strict";
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registrarPanambiSocialFotos } = require('../panambi-social-fotos');

async function escenario(t, { activo = true, fallaMeta = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'panambi-test-'));
  const env = { PANAMBI_SOCIAL_ENABLED: 'true', PANAMBI_META_COMMAND_ENABLED: String(activo), PANAMBI_SOCIAL_MEDIA_DIR: dir };
  const previo = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [k,v] of Object.entries(previo)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await fs.rm(dir, { recursive: true, force: true });
  });
  const propio = '595000000000@c.us';
  const mensajes = [], llamadas = [], errores = [];
  let listener, id = 0;
  const client = { info: { wid: { user: '595000000000', _serialized: propio } },
    on(evento, fn) { assert.equal(evento, 'message_create'); listener = fn; },
    async sendMessage(destino, texto) { assert.equal(destino, propio); mensajes.push(texto); } };
  const axios = { async post(url, body) {
    const ruta = url.split('/').pop(); llamadas.push({ ruta, body });
    if (ruta === 'identificar-foto') {
      const encontrada = !!body.modeloConfirmado || Buffer.from(body.mediaBase64, 'base64').toString() !== 'desconocida';
      return { data: { data: { encontrada, marca: 'MARCA', modelo: body.modeloConfirmado || 'MODELO', borradorComercial: encontrada ? { textoCompleto: 'Anuncio verificado', textoWhatsApp: 'Vista comercial' } : null } } };
    }
    if (ruta === 'media') return { data: { imagenUrl: 'https://example.invalid/flyer.jpg' } };
    assert.equal(ruta, 'publicar-meta');
    if (fallaMeta && !body.simulacion) throw Error('timeout simulado');
    return { data: { resultados: [{ red: 'facebook', exito: true }, { red: 'instagram', exito: true }] } };
  } };
  registrarPanambiSocialFotos(client, { axios, apiUrl: 'http://mock.invalid', internalKey: 'mock', logger: { log(){}, warn(){}, error(...args){ errores.push(args); } } });
  function emitir(tipo, body, opts = {}) {
    return listener({ type: tipo, body, fromMe: true, from: propio, to: propio, timestamp: Math.floor(Date.now()/1000), id: { _serialized: `msg-${++id}`, remote: propio }, async downloadMedia() { return { mimetype: 'image/jpeg', data: Buffer.from(body || 'flyer').toString('base64') }; }, ...opts });
  }
  return { mensajes, llamadas, errores, chat: (s, o) => emitir('chat', s, o), foto: (s='flyer', o) => emitir('image', s, o), publicaciones: () => llamadas.filter(x => x.ruta === 'publicar-meta' && !x.body.simulacion), identificaciones: () => llamadas.filter(x => x.ruta === 'identificar-foto'), ultimo: () => mensajes.at(-1) };
}

test('individual: vista previa, simulación, aprobación y no repetir; siguiente flyer', async t => {
  const e = await escenario(t); await e.foto();
  assert.match(e.ultimo(), /Texto para redes/); assert.equal(e.publicaciones().length, 0);
  await e.chat('#SIMULAR'); assert.equal(e.publicaciones().length, 0);
  assert.equal(e.llamadas.filter(x => x.ruta === 'publicar-meta' && x.body.simulacion).length, 1);
  await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 1);
  assert.equal(e.publicaciones()[0].body.confirmacion, 'PUBLICAR');
  assert.equal(e.publicaciones()[0].body.facebook, true); assert.equal(e.publicaciones()[0].body.instagram, true);
  await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 1);
  await e.chat('#CANCELAR'); assert.match(e.ultimo(), /ya fue procesada/);
  await e.foto('siguiente'); await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 2); assert.deepEqual(e.errores, []);
});
test('individual pendiente no se sustituye ni se convierte a lote; cancelar', async t => {
  const e = await escenario(t); await e.foto(); await e.foto('otra'); await e.chat('#PUBLICARMOTOS');
  assert.equal(e.identificaciones().length, 1); assert.match(e.ultimo(), /individual pendiente/);
  await e.chat('#CANCELAR'); await e.chat('#PUBLICAR'); assert.match(e.ultimo(), /No tenés publicaciones pendientes/); assert.equal(e.publicaciones().length, 0);
});
test('lote FIFO, resumen obligatorio, omitir no reconocida, conservar al reiniciar comando', async t => {
  const e = await escenario(t); await e.chat('#PUBLICARMOTOS');
  await Promise.all([e.foto('uno'), e.foto('desconocida'), e.foto('tres')]);
  await e.chat('#PUBLICARMOTOS'); assert.match(e.ultimo(), /lote activo/);
  await e.chat('#PUBLICAR'); assert.match(e.ultimo(), /Primero revisá/); assert.equal(e.publicaciones().length, 0);
  await e.chat('#RESUMEN'); assert.match(e.ultimo(), /2 listas, 1 omitidas/);
  await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 2);
  await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 2); assert.deepEqual(e.errores, []);
});
test('individual no reconocido: no publicar; corrección manual y revisión', async t => {
  const e = await escenario(t); await e.foto('desconocida'); await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 0);
  await e.chat('#MODELO 1 MODELO EXACTO'); assert.match(e.mensajes.join('\n'), /Texto corregido para redes/);
  await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 0);
  await e.chat('#RESUMEN'); await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 1);
});
test('comandos sin borrador y chats ajenos', async t => {
  const e = await escenario(t); await e.chat('#CANCELAR'); assert.match(e.ultimo(), /No tenés/);
  const n = e.mensajes.length; await e.foto('cliente', { fromMe: false }); await e.foto('ajeno', { to: 'otro@c.us' });
  await e.chat('#PUBLICAR', { to: 'otro@c.us' }); assert.equal(e.mensajes.length, n); assert.equal(e.llamadas.length, 0);
});
test('publicador deshabilitado y cancelación del lote', async t => {
  const e = await escenario(t, { activo: false }); await e.chat('#PUBLICARMOTOS'); await e.foto(); await e.chat('#RESUMEN'); await e.chat('#PUBLICAR');
  assert.match(e.ultimo(), /deshabilitado/); assert.equal(e.publicaciones().length, 0);
  await e.chat('#CANCELAR'); assert.match(e.ultimo(), /cancelada/);
});
test('fallo de Meta bloquea reenvío automático', async t => {
  const e = await escenario(t, { fallaMeta: true }); await e.foto(); await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 1);
  assert.match(e.ultimo(), /comprobá ambas redes/); await e.chat('#PUBLICAR'); assert.equal(e.publicaciones().length, 1);
});
