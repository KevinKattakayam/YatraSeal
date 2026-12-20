import qrcode from './vendor/qrcode.mjs';
export function encodePass(envelope) { if (!envelope?.payload || !envelope?.signature) throw Error('Signed pass required'); return JSON.stringify(envelope); }
export function decodePass(text) { const parsed = JSON.parse(text); if (!parsed?.payload || typeof parsed.signature !== 'string') throw Error('QR does not contain a signed pass'); return parsed; }
export function qrSvg(envelope) { const qr = qrcode(0, 'L'); qr.addData(encodePass(envelope)); qr.make(); return qr.createSvgTag({ cellSize: 5, margin: 4, scalable: true }); }
