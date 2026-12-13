# Vendored: libsodium.js 0.7.15

These two files are byte-for-byte copies of the official
libsodium.js 0.7.15 distribution (ISC license, Frank Denis /
Ahmad Ben Mrad), vendored so the extension needs no build step:

- `libsodium.js` — from the npm package `libsodium@0.7.15`,
  `dist/modules/libsodium.js` (asm.js build; no WebAssembly is
  compiled, so the MV3 extension-page CSP is unaffected)
- `libsodium-wrappers.js` — from the npm package
  `libsodium-wrappers@0.7.15`, `dist/modules/libsodium-wrappers.js`

They are loaded as classic scripts by `src/popup.html`, in the
order above, and expose `window.sodium`. Only the popup uses
them, for the VALORANT store link (development build): sealing
the Riot cookie string with `crypto_box_seal` so the plaintext
never leaves the browser in the clear.

To update, replace both files with the same version from the
npm packages and re-check that the popup still seals (the
spike-side round-trip check in ivrm-web #2466 covers the format).
