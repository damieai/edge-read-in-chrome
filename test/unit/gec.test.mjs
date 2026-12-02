// The token must match the reference implementation (edge-tts drm.py) exactly: these vectors were
// produced by running that implementation for fixed timestamps.
import assert from 'node:assert/strict';
import test from 'node:test';
import { generateSecMsGecV2 } from '../../src/offscreen/tts/gec.js';

const VECTORS = [
  [0, '52BC7A17B50DFEC9-28C4394775C8751CD2F6859C030C06DB1489ACAB3B3A7651831FC26895177ED6'],
  [1700000000, '2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2'],
  [1796176508, 'C703306EC0EAF5FB-9EC1C9F3851779AE3646FBEC7726E4AA7D54D0AFF89A7C25B9D636C3198646DF'],
  [1796180000.7, 'AFA10074333F085B-311B6DD7729B7A3046FAC11CFC439F723BC187C72289259F312455DEF45E6D4C'],
  [1900000299, '647D921ABF5BC808-81A90883C815B868AB9B45E0B3F4B27B045F3B5C5BE24D945DE4A6731609C990'],
  [2100000000, 'ACBA0474B3A68052-07196968B2A38D0003326DA195739397B1A03FB92F867DD6A05A00BC65A538EF'],
  [4102444800, 'DD230DB44FEE2FD7-DA0D4FA797866E36C992FABB81DD2F9DB37EB74D675D63228277003DCD3F9F8C'],
];

test('Sec-MS-GEC v2 matches the reference vectors', () => {
  for (const [timestamp, expected] of VECTORS) assert.equal(generateSecMsGecV2(timestamp), expected, `timestamp ${timestamp}`);
});

test('the token only changes every five minutes', () => {
  const base = 1796176500; // a multiple of 300 once shifted to the Windows epoch
  assert.equal(generateSecMsGecV2(base), generateSecMsGecV2(base + 299));
  assert.notEqual(generateSecMsGecV2(base), generateSecMsGecV2(base + 300));
});
