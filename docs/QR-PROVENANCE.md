# Vendored QR provenance

On 20 December 2026 the staged files were compared byte-for-byte with published npm release archives. Exact byte matches show there are no local modifications to these distribution files relative to those releases; they do not identify who originally imported them or prove ownership of other project assets.

| Staged file | Exact release file and SHA-256 | License and provenance |
| --- | --- | --- |
| `web/vendor/jsQR.js` | [`jsqr@1.4.0`](https://www.npmjs.com/package/jsqr/v/1.4.0), `package/dist/jsQR.js`; `bc40c8a15196236b2314db0856f72ca0b49980cd5413b8c852a7349f5fee0859` | Apache-2.0; [upstream source revision](https://github.com/cozmo/jsQR/tree/49a9633931fb8030ac2fc9cecc121d6e5a19f9a3). The archive license is retained at [jsqr-LICENSE](../web/vendor/jsqr-LICENSE); the text differs only in normalized final whitespace from the archive. The exact upstream revision tree and npm archive contained no separately named NOTICE file. Apache terms still apply to distribution. |
| `web/vendor/qrcode.mjs` | [`qrcode-generator@2.0.4`](https://www.npmjs.com/package/qrcode-generator/v/2.0.4), `package/dist/qrcode.mjs`; `ea91d7118a5395289170da848b7c6758b996163bfbccf312591ab65a4911b7c0` | MIT; [upstream source revision](https://github.com/kazuhikoarase/qrcode-generator/tree/83b7e8fe3fddd3b0368dbafd6ce56995bd25e3c8). The source retains the 2009 Kazuhiko Arase copyright and trademark notice; the full MIT notice is at [qrcode-generator-LICENSE](../web/vendor/qrcode-generator-LICENSE). The archive and exact upstream tree contained no separately named NOTICE file. |

Archive SHA-256 values were `b5299b37917a1fe7a8cab9dd5cc6b8accf82663add80abe5bf7761a921cc6602` (jsQR) and `02e2e18a99a90b02dad940851f59b7c3c5fd1ab79cbdece8595cb06328878159` (qrcode-generator). The retained qrcode README has not been independently matched to the exact release. This technical review is not a determination of all legal obligations.
