import test from 'node:test';
import assert from 'node:assert/strict';
import {queueNotification} from './public/notifications.js';
import {qrMatrix, qrSvg} from './public/qr.js';

test('queue alerts follow transitions without repeating on every refresh', () => {
  const waiting = {status: 'Waiting', available: true, ahead: 2};
  const near = {...waiting, ahead: 1};
  const paused = {...near, available: false};
  const called = {...near, status: 'Called', ahead: null};
  const missed = {...called, status: 'Missed'};

  assert.equal(queueNotification(null, waiting), null);
  assert.match(queueNotification(waiting, near).title, /approaching/);
  assert.equal(queueNotification(near, {...near, ahead: 0}), null);
  assert.match(queueNotification(near, paused).title, /paused/);
  assert.equal(queueNotification(paused, paused), null);
  assert.match(queueNotification(paused, near).title, /resumed/);
  assert.match(queueNotification(near, called).title, /called/);
  assert.equal(queueNotification(called, called), null);
  assert.match(queueNotification(called, missed).title, /missed/);
  assert.equal(queueNotification(missed, missed), null);
  assert.match(queueNotification(missed, near).title, /approaching/);
});

test('five-minute warning, doctor unavailable, and cancellation alerts trigger once', () => {
  const far = {status: 'Waiting', available: true, doctorStatus: 'Available', ahead: 3, estimate: [15, 22]};
  const fiveMin = {...far, ahead: 2, estimate: [3, 5]};
  const stillFiveMin = {...fiveMin, estimate: [2, 4]};
  const onBreak = {...fiveMin, available: false, doctorStatus: 'On break'};
  const cancelled = {...fiveMin, status: 'Cancelled'};

  assert.equal(queueNotification(null, far), null);
  assert.match(queueNotification(far, fiveMin).title, /5-minute warning/i);
  assert.equal(queueNotification(fiveMin, stillFiveMin), null);
  assert.match(queueNotification(fiveMin, onBreak).title, /Doctor unavailable/i);
  assert.match(queueNotification(fiveMin, cancelled).title, /cancelled/i);
});

test('qr generator produces valid QR matrix and SVG with finder patterns', () => {
  const url = 'http://127.0.0.1:3000/#track/550e8400-e29b-41d4-a716-446655440000';
  const matrix = qrMatrix(url);
  assert.ok(matrix.version >= 3);
  assert.equal(matrix.size, matrix.version * 4 + 17);
  // Top-left, top-right, bottom-left 7x7 finder centers must be dark (1)
  assert.equal(matrix.modules[3][3], 1);
  assert.equal(matrix.modules[3][matrix.size - 4], 1);
  assert.equal(matrix.modules[matrix.size - 4][3], 1);
  // Top-left finder outer ring (0,0..6) must be dark
  for (let i = 0; i < 7; i++) {
    assert.equal(matrix.modules[0][i], 1);
    assert.equal(matrix.modules[i][0], 1);
  }
  const svg = qrSvg(url, {size: 180, label: 'Token D1-001'});
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /aria-label="Token D1-001"/);
  assert.match(svg, /<path d="M/);
});
