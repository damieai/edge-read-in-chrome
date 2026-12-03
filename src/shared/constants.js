// Everything that depends on Microsoft's (unofficial) read-aloud service lives here.
// When the service changes, this file and offscreen/tts/gec.js are the places to update.
export const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
export const TTS_HOST = 'speech.platform.bing.com';
// The end-to-end tests build the extension against a local stand-in for the service (scripts/build.mjs).
const ORIGIN = (typeof __ERA_TTS_ORIGIN__ !== 'undefined' && __ERA_TTS_ORIGIN__) || `https://${TTS_HOST}`;
const BASE = `${ORIGIN}/consumer/speech/synthesize/readaloud`;
export const WSS_URL = `${BASE.replace(/^http/, 'ws')}/edge/v1`;
export const VOICES_URL = `${BASE}/voices/list`;
// Edge release the token version is tied to. Bump together with gec.js if handshakes start failing.
export const EDGE_FULL_VERSION = '143.0.3650.75';
export const SEC_MS_GEC_VERSION = `2-${EDGE_FULL_VERSION}`;
export const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
export const AUDIO_MIME = 'audio/mpeg';

// The service only checks that the User-Agent claims to be Edge.
export function edgeUserAgent(ua) {
  const major = /Chrome\/(\d+)/.exec(ua)?.[1] ?? EDGE_FULL_VERSION.split('.')[0];
  return `${ua.replace(/\s*Edg\/\S+/g, '')} Edg/${major}.0.0.0`;
}

// The service clamps prosody rate to this range; anything beyond is done by the audio element.
export const MIN_NATIVE_RATE = 0.5;
export const MAX_NATIVE_RATE = 2;
export const MIN_RATE = 0.5;
export const MAX_RATE = 3;

export const BAR_HOST_ID = 'era-read-aloud-host';

/** True in the builds the end-to-end tests run, which expose a few internals to them. */
export const TEST_BUILD = typeof __ERA_TEST__ !== 'undefined' && !!__ERA_TEST__;
