// VALORANT store link (development build, ivrm-web #2466):
// copy this file to `riot-seal-config.js` in the same directory
// and fill in the developer's sealed-box public key (base64url,
// no padding, 43 characters for a 32-byte X25519 key).
//
// `riot-seal-config.js` is gitignored on purpose: the real key
// only ever lives in the packaged development build, never in
// this repository. Without the file (or with an empty key) the
// popup keeps the VALORANT section disabled.
export const RIOT_SEAL_PUBLIC_KEY = "";
