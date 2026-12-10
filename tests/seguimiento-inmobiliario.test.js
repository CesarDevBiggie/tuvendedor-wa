const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registrarSeguimientoInmobiliarioRoutes } = require('../seguimiento-inmobiliario-routes');
const telefono = '595981234567';
const idEnvio = 4000000000000000;
function setup(t, opciones = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inm-seg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let handler, enviados = 0;
  const app = { post: (ruta, fn) => { assert.equal(ruta, '/crm/enviar-seguimiento-inmobiliario'); handler = fn; } };
  const client = {
    getNumberId: async () => ({ _serialized: `${telefono}@c.us` }),
    getChatById: async () => ({ isGroup: false, fetchMessages: async () => [{ fromMe: true, body: 'Menú anterior' }] }),
    sendMessage: async () => { enviados++; return { id: { _serialized: 'mensaje-1' } }; },
    ...opciones.client,
  };
  const registrar = () => registrarSeguimientoInmobiliarioRoutes({ app, client, internalKey: 'test-key', isReady: () => true,
    hayPendiente: () => false, archivoDedupe: path.join(dir, 'solo-inmobiliaria.json'), ...opciones.config });
  registrar();
  async function invocar(body = {}, key = 'test-key') {
    const res = { code: 200, body: null, status(n) { this.code = n; return this; }, json(v) { this.body = v; return this; } };
    await handler({ headers: { 'x-tuvendedor-internal-key': key }, body: { idEnvio, telefono, identificador: telefono, esperado: 'Menú anterior', mensaje: 'Seguimiento', ...body } }, res);
    return res;
  }
  return { invocar, registrar, cantidad: () => enviados };
}
test('envío confirmado y deduplicación persistente tras reinicio', async t => {
  const x = setup(t);
  assert.equal((await x.invocar()).body.success, true);
  x.registrar();
  assert.equal((await x.invocar()).body.duplicate, true);
  assert.equal(x.cantidad(), 1);
});
test('rechaza identificadores de motos y credenciales inválidas', async t => {
  const x = setup(t);
  assert.equal((await x.invocar({ idEnvio: 12 })).code, 400);
  assert.equal((await x.invocar({}, 'bad')).code, 401);
  assert.equal(x.cantidad(), 0);
});
test('no envía si hay entrada en curso', async t => {
  const x = setup(t, { config: { hayPendiente: () => true } });
  assert.equal((await x.invocar()).body.noEnviado, true);
  assert.equal(x.cantidad(), 0);
});
test('no envía si el cliente respondió o el asesor cambió el chat', async t => {
  for (const ultimo of [{ fromMe: false, body: 'No' }, { fromMe: true, body: 'Mensaje humano' }]) {
    const x = setup(t, { client: { getChatById: async () => ({ fetchMessages: async () => [ultimo] }) } });
    assert.equal((await x.invocar()).code, 409);
    assert.equal(x.cantidad(), 0);
  }
});
test('no reintenta una entrega ambigua aunque se reinicie el proceso', async t => {
  let intentos = 0;
  const x = setup(t, { client: { sendMessage: async () => { intentos++; throw new Error('sin confirmación'); } } });
  assert.equal((await x.invocar()).code, 500);
  x.registrar();
  assert.equal((await x.invocar()).code, 409);
  assert.equal(intentos, 1);
});
test('canal pausado no envía', async t => {
  const x = setup(t, { config: { isReady: () => false } });
  assert.equal((await x.invocar()).code, 503);
  assert.equal(x.cantidad(), 0);
});

test('acepta diferencias de transporte sin cambiar contenido', async t => {
  const x = setup(t, { client: { getChatById: async () => ({ fetchMessages: async () => [{ fromMe: true, body: 'Menu\u0301 anterior\u00a0\r\n' }] }) } });
  assert.equal((await x.invocar()).code, 200);
  assert.equal(x.cantidad(), 1);
});
test('diagnostica lectura fallida y no envía', async t => {
  const x = setup(t, { client: { getChatById: async () => { throw new Error('fallo'); } } });
  const r = await x.invocar();
  assert.equal(r.code, 409);
  assert.match(r.body.message, /lectura_fallida/);
  assert.equal(x.cantidad(), 0);
});
test('no envía si el cliente responde entre verificaciones', async t => {
  let lecturas = 0;
  const x = setup(t, { client: { getChatById: async () => ({ fetchMessages: async () => [++lecturas === 1 ? { fromMe: true, body: 'Menú anterior' } : { fromMe: false, body: 'No' }] }) } });
  assert.equal((await x.invocar()).code, 409);
  assert.equal(x.cantidad(), 0);
});
test('no usa chat alternativo si LID verificado tiene respuesta nueva', async t => {
  const x = setup(t, { config: { resolverLid: async () => telefono }, client: { getChatById: async id => ({ fetchMessages: async () => [id.endsWith('@lid') ? { fromMe: false, body: 'No' } : { fromMe: true, body: 'Menú anterior' }] }) } });
  assert.equal((await x.invocar({ identificador: '123456789012345' })).code, 409);
  assert.equal(x.cantidad(), 0);
});

function lecturaAlternativa({ entrante = false, claveDistinta = false, cambio = false, errorFetch = false } = {}) {
  let lecturas = 0;
  return {
    getChatById: async () => {
      if (errorFetch) return { fetchMessages: async () => { throw new Error('serializacion mensaje'); } };
      throw new Error('serializacion chat');
    },
    pupPage: { evaluate: async (fn, id) => {
      lecturas++;
      const fromMe = !(entrante || (cambio && lecturas > 1));
      const ultimo = { id: { $1: 'ultimo', fromMe }, body: fromMe ? 'Menú anterior' : 'No', t: 100 };
      const chat = { id: { $1: id }, t: 100, lastReceivedKey: { $1: claveDistinta ? 'otro' : 'ultimo' },
        msgs: { getModelsArray: () => [ultimo] } };
      global.window = { require: name => name === 'WAWebWidFactory' ? { createWid: v => v } : { Chat: { get: () => chat } } };
      try { return await fn(id); } finally { delete global.window; }
    } },
  };
}
test('lectura alternativa verifica LID y formato $1 sin serializar chat', async t => {
  const x = setup(t, { client: lecturaAlternativa(), config: { resolverLid: async () => telefono } });
  assert.equal((await x.invocar({ identificador: '123456789012345' })).code, 200);
  assert.equal(x.cantidad(), 1);
});
test('lectura alternativa recupera fallo de fetchMessages', async t => {
  const x = setup(t, { client: lecturaAlternativa({ errorFetch: true }) });
  assert.equal((await x.invocar()).code, 200);
});
test('lectura alternativa rechaza mensaje entrante', async t => {
  const x = setup(t, { client: lecturaAlternativa({ entrante: true }) });
  assert.equal((await x.invocar()).code, 409);
  assert.equal(x.cantidad(), 0);
});
test('lectura alternativa rechaza colección sin extremo verificable', async t => {
  const x = setup(t, { client: lecturaAlternativa({ claveDistinta: true }) });
  assert.equal((await x.invocar()).code, 409);
  assert.equal(x.cantidad(), 0);
});
test('lectura alternativa vuelve a validar antes de enviar', async t => {
  const x = setup(t, { client: lecturaAlternativa({ cambio: true }) });
  assert.equal((await x.invocar()).code, 409);
  assert.equal(x.cantidad(), 0);
});
