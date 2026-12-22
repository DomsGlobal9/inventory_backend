// The QR-linking fix (see ../patch-pairing.cjs), rewritten for Baileys 7.0.2.
//
// 7.0.2 still reads the pairing secret once per QR flow and has no handler for companion_reg_refresh
// (that arrives in Baileys 7.2.x), so a phone scanning after WhatsApp rotated the secret says
// "Couldn't link device". Same fix as for rc.9: read the secret at render time, and on the
// notification rotate it and redraw the QR that is on screen. 7.0.2 builds the QR with
// buildPairingQRData(...), so that call is kept.
//
// Run at image build time. Fails the build if the code it expects is not there.
const fs = require('fs');

const FILE = '/evolution/node_modules/baileys/lib/Socket/socket.js';
let src = fs.readFileSync(FILE, 'utf8');

const swaps = [
  [
    `    // QR gen\n    ws.on('CB:iq,type:set,pair-device', async (stanza) => {`,
    `    // Redraws the QR on screen with the current secret; set while a QR flow is live.\n    let refreshPairingQR;\n    // QR gen\n    ws.on('CB:iq,type:set,pair-device', async (stanza) => {`
  ],
  [
    `        const advB64 = creds.advSecretKey;\n        let qrMs = qrTimeout || 60000; // time to let a QR live`,
    `        let currentRef;\n        // The secret is read per render: a companion_reg_refresh rotates it mid-flow.\n        const renderQR = (ref) => ev.emit('connection.update', { qr: buildPairingQRData(ref, noiseKeyB64, identityKeyB64, creds.advSecretKey, browser) });\n        refreshPairingQR = () => { if (currentRef !== undefined) renderQR(currentRef); };\n        let qrMs = qrTimeout || 60000; // time to let a QR live`
  ],
  [
    `            const ref = refNode.content.toString('utf-8');\n            const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, advB64, browser);\n            ev.emit('connection.update', { qr });`,
    `            const ref = refNode.content.toString('utf-8');\n            currentRef = ref;\n            renderQR(ref);`
  ],
  [
    `    // device paired for the first time\n    // if device pairs successfully, the server asks to restart the connection\n    ws.on('CB:iq,,pair-success', async (stanza) => {`,
    `    // The server retiring an unlinked companion's secret. Rotate it and redraw the same ref:
    // that ref has not expired, and spending a new one would drain the server's allotment.
    ws.on('CB:notification,type:companion_reg_refresh', (node) => {
        if (!['companion_reg_refresh', 'pair-device-rotate-qr'].some(tag => getBinaryNodeChild(node, tag))) {
            logger.warn({ id: node.attrs.id }, 'companion_reg_refresh without an expected child; ignoring');
            return;
        }
        // A linked session's secret is what the link is verified against: never re-mint it.
        if (creds.me) {
            return;
        }
        creds.advSecretKey = randomBytes(32).toString('base64');
        ev.emit('creds.update', { advSecretKey: creds.advSecretKey });
        logger.info({ id: node.attrs.id }, 'rotated the pairing secret on companion_reg_refresh; redrawing the QR');
        refreshPairingQR?.();
    });
    // device paired for the first time
    // if device pairs successfully, the server asks to restart the connection
    ws.on('CB:iq,,pair-success', async (stanza) => {`
  ]
];

for (const [from, to] of swaps) {
  const at = src.indexOf(from);
  if (at === -1 || src.indexOf(from, at + 1) !== -1) {
    console.error('pairing patch (7.0.2): expected code not found exactly once:\n' + from.split('\n')[0]);
    process.exit(1);
  }
  src = src.replace(from, to);
}
if (!/import \{ randomBytes \} from 'crypto';/.test(src)) {
  console.error('pairing patch (7.0.2): randomBytes import missing');
  process.exit(1);
}
fs.writeFileSync(FILE, src);
console.log('pairing patch (7.0.2) applied');
