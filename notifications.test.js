import test from 'node:test';
import assert from 'node:assert/strict';
import {queueNotification} from './public/notifications.js';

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
