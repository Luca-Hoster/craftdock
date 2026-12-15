'use strict';
// Zentraler Event-Bus: Server-Instanzen, Scheduler etc. senden Events,
// die WebSocket-Schicht verteilt sie an berechtigte Clients.
const { EventEmitter } = require('events');
const bus = new EventEmitter();
bus.setMaxListeners(200);
module.exports = bus;
