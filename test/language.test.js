import test from 'node:test';
import assert from 'node:assert/strict';
import { codeOf, decideLock, needsRedo, hasNonLatin, meetingLanguage } from '../app/lib/language.js';

test('Whisper language names map to codes', () => {
  assert.equal(codeOf('Kannada'), 'kn'); assert.equal(codeOf('english'), 'en'); assert.equal(codeOf('hi'), 'hi'); assert.equal(codeOf(''), null); assert.equal(codeOf('Klingon xx'), null);
});
test('Lock to the majority non-English language once there is enough speech', () => {
  // the real Kannada call: snippets detected as Telugu, Tamil, Kannada, Kannada, English
  const call = [{ code: 'te', sec: 12.8 }, { code: 'ta', sec: 13.1 }, { code: 'kn', sec: 14.2 }, { code: 'kn', sec: 16.2 }, { code: 'en', sec: 6.1 }];
  assert.equal(decideLock(call.slice(0, 2)), null, 'too little speech yet');
  assert.equal(decideLock(call), null, 'no clear majority yet (Kannada 55 %)');
  assert.equal(decideLock([...call, { code: 'kn', sec: 20 }]), 'kn');
  assert.equal(decideLock([{ code: 'en', sec: 300 }]), null, 'English-only meetings stay on auto');
  assert.equal(decideLock([{ code: 'hi', sec: 25 }, { code: 'en', sec: 100 }, { code: 'hi', sec: 10 }]), 'hi', 'Hinglish: English snippets do not block a Hindi lock');
});
test('Only off-language, non-English snippets are redone', () => {
  assert.equal(needsRedo('ta', 'kn'), true); assert.equal(needsRedo('en', 'kn'), false); assert.equal(needsRedo('kn', 'kn'), false); assert.equal(needsRedo('ta', null), false);
});
test('Script detection and meeting language', () => {
  assert.equal(hasNonLatin('ಹಲೋ sir'), true); assert.equal(hasNonLatin('haan, kal 10 baje — okay?'), false);
  assert.equal(meetingLanguage({ language: 'kn' }), 'kn'); assert.equal(meetingLanguage({ language: 'auto', lockedLanguage: 'ta' }), 'ta'); assert.equal(meetingLanguage({}), null);
});
