'use strict';
// Pruebas unitarias de los grupos (v2.0): nivel por encima de los clientes.
// Uso:  node --test test/unidad/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SRC = path.join(__dirname, '..', '..', 'api', 'src');
const DB = require(path.join(SRC, 'db.js'));

const tmpDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iit-grupos-')), 'hub.db');

test('crear, listar, ordenar y renombrar grupos', () => {
  const store = DB.open(tmpDb());
  const cda = store.createGroup({ name: 'CDA', color: '#22d3ee' });
  const hot = store.createGroup({ name: 'Hoteles' });
  assert.equal(cda.id, 'cda');
  assert.equal(cda.position, 1);
  assert.equal(hot.position, 2);
  assert.deepEqual(store.listGroups().map((g) => g.name), ['CDA', 'Hoteles']);

  // el orden lo da position, no el nombre
  store.updateGroup(hot.id, { position: 0 });
  assert.deepEqual(store.listGroups().map((g) => g.name), ['Hoteles', 'CDA']);

  store.updateGroup(cda.id, { name: 'CDA Bogotá', color: '#34f5a4' });
  assert.equal(store.getGroup('cda').name, 'CDA Bogotá');
  assert.equal(store.getGroup('cda').color, '#34f5a4');
  // nombre único sin distinguir mayúsculas
  assert.equal(store.groupByName('cda bogotá').id, 'cda');
  assert.equal(store.groupByName('CDA BOGOTA').id, 'cda', 'sin distinguir acentos ni mayúsculas fuera de ASCII');
  assert.throws(() => store.createGroup({ name: 'hoteles' }), /UNIQUE/);
});

test('ids de grupo sin acentos y sin choques', () => {
  const store = DB.open(tmpDb());
  assert.equal(store.createGroup({ name: 'Oficina IIT Bogotá' }).id, 'oficina-iit-bogota');
  store.db.prepare("UPDATE groups SET name = 'otro nombre' WHERE id = 'oficina-iit-bogota'").run();
  assert.equal(store.createGroup({ name: 'Oficina IIT Bogota' }).id, 'oficina-iit-bogota-2');
  // un nombre sin letras ni números no queda como "cliente"
  assert.equal(store.createGroup({ name: '***' }).id, 'grupo');
});

test('clientes en grupos: conteos de clientes y máquinas', () => {
  const store = DB.open(tmpDb());
  const g = store.createGroup({ name: 'CDA' });
  const ecotec = store.createClient('CDA Ecotec');
  const sur = store.createClient('CDA Autopista Sur');
  store.createClient('Hotel Sur');
  store.setClientGroup(ecotec.id, g.id);
  store.setClientGroup(sur.id, g.id);
  store.createMachine({ id: 'eco-pc1', name: 'PC1', client: ecotec.name, clientId: ecotec.id, description: '', tokenHash: 'x' });
  store.createMachine({ id: 'eco-pc2', name: 'PC2', client: ecotec.name, clientId: ecotec.id, description: '', tokenHash: 'y' });
  store.createMachine({ id: 'sur-pc1', name: 'PC1', client: sur.name, clientId: sur.id, description: '', tokenHash: 'z' });

  const [row] = store.listGroups();
  assert.equal(row.clients, 2);
  assert.equal(row.machines, 3);
  assert.equal(store.getClient(ecotec.id).group_id, g.id);
  assert.equal(store.listClients().find((c) => c.name === 'Hotel Sur').group_id, null);

  // quitar del grupo
  store.setClientGroup(sur.id, null);
  assert.equal(store.listGroups()[0].clients, 1);
  assert.equal(store.listGroups()[0].machines, 2);
});

test('borrar un grupo deja a sus clientes sin grupo y no borra nada más', () => {
  const store = DB.open(tmpDb());
  const g = store.createGroup({ name: 'Temporal' });
  const c = store.createClient('Cliente A');
  store.setClientGroup(c.id, g.id);
  store.createMachine({ id: 'a-pc', name: 'PC', client: c.name, clientId: c.id, description: '', tokenHash: 'x' });

  assert.equal(store.deleteGroup(g.id), true);
  assert.equal(store.getGroup(g.id), null);
  assert.equal(store.getClient(c.id).group_id, null);
  assert.ok(store.getMachine('a-pc'));
  assert.equal(store.deleteGroup(g.id), false);
});

test('migración: una base de la versión 1.x sin grupos se actualiza conservando los clientes', () => {
  const file = tmpDb();
  // esquema mínimo de la 1.x: clients sin group_id y sin tabla groups
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE clients (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at INTEGER NOT NULL);
            INSERT INTO clients VALUES ('hotel-sur', 'Hotel Sur', 1);`);
  old.close();

  const store = DB.open(file);
  const cols = store.db.prepare('PRAGMA table_info(clients)').all().map((c) => c.name);
  assert.ok(cols.includes('group_id'));
  assert.equal(store.getClient('hotel-sur').name, 'Hotel Sur');
  assert.equal(store.getClient('hotel-sur').group_id, null);
  const g = store.createGroup({ name: 'Hoteles' });
  store.setClientGroup('hotel-sur', g.id);
  assert.equal(store.listGroups()[0].clients, 1);

  // abrir de nuevo no repite la migración
  const again = DB.open(file);
  assert.equal(again.getClient('hotel-sur').group_id, g.id);
});
