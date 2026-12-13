import { describe, expect, it } from 'vitest';
import type { LegalActions } from '@fairpoker/core';
import { money } from '../src/format';
import { confirmWord, parseVoice, soundOf } from '../src/voice';

/** Facing a 25¢ bet at 10¢/25¢ blinds with $25 behind: call 25¢, min raise to 50¢. */
const facingBet: LegalActions = {
  seat: 0,
  canCheck: false,
  callAmount: 25,
  callIsAllIn: false,
  canBetOrRaise: true,
  isBet: false,
  minTo: 50,
  maxTo: 2500,
  currentBet: 25,
  streetBet: 0,
  stack: 2500,
} as LegalActions;

/** First to act on the flop: check, or bet from 25¢. */
const unopened: LegalActions = { ...facingBet, canCheck: true, callAmount: 0, isBet: true, minTo: 25, currentBet: 0 };

const ctx = (legal: LegalActions) => ({ legal, bigBlind: 25, pot: 60, fmt: money });
const say = (text: string, legal = facingBet) => parseVoice(text, ctx(legal));

describe('voice commands', () => {
  it('understands the simple actions', () => {
    expect(say('fold')).toMatchObject({ ok: true, action: { kind: 'fold' } });
    expect(say('call')).toMatchObject({ ok: true, action: { kind: 'call' }, label: 'Call 25¢' });
    expect(say('Check', unopened)).toMatchObject({ ok: true, action: { kind: 'check' } });
    expect(say('call', unopened)).toMatchObject({ ok: true, action: { kind: 'check' } });
    expect(say("I'm all in")).toMatchObject({ ok: true, action: { kind: 'allin' } });
  });

  it('understands common mis-hearings of the one-word commands', () => {
    for (const heard of ['Paul', 'Col.', 'Cole', 'Kohl', 'Carl', 'cold', 'Call.', ' call ']) {
      expect(say(heard)).toMatchObject({ ok: true, action: { kind: 'call' } });
    }
    for (const heard of ['Czech', 'chuck', 'Check.']) {
      expect(say(heard, unopened)).toMatchObject({ ok: true, action: { kind: 'check' } });
    }
    expect(say('Fault')).toMatchObject({ ok: true, action: { kind: 'fold' } });
    expect(say('cheque', unopened)).toMatchObject({ ok: true, action: { kind: 'check' } });
    expect(say('Bet.', unopened)).toMatchObject({ ok: true, action: { kind: 'bet', to: 25 } });
    expect(say('bat two dollars', unopened)).toMatchObject({ ok: true, action: { kind: 'bet', to: 200 } });
    expect(say('Race to $2')).toMatchObject({ ok: true, action: { kind: 'raise', to: 200 } });
    expect(say('call $1', { ...facingBet, callAmount: 100, currentBet: 100, minTo: 200 })).toMatchObject({ ok: true, action: { kind: 'call' }, label: 'Call $1' });
  });

  it('hears "call", "check" and "fold" through accents, by sound', () => {
    expect(soundOf('call')).toBe('KL');
    for (const heard of ['car', 'core', 'kol', 'kawl', 'goal', 'cuál', 'cool', 'I call', "I'll call it"]) {
      expect(say(heard)).toMatchObject({ ok: true, action: { kind: 'call' } });
    }
    for (const heard of ['shake', 'chek', 'jack']) {
      expect(say(heard, unopened)).toMatchObject({ ok: true, action: { kind: 'check' } });
    }
    for (const heard of ['fault', 'folt']) {
      expect(say(heard)).toMatchObject({ ok: true, action: { kind: 'fold' } });
    }
    // "call" with its "k" clipped off; "all in" stays all-in.
    expect(say('all')).toMatchObject({ ok: true, action: { kind: 'call' } });
    expect(say('all in')).toMatchObject({ ok: true, action: { kind: 'allin' } });
    // Everyday words don't become commands.
    for (const heard of ['what a hand', 'nice one', 'go on then', 'but']) {
      expect(say(heard)).toMatchObject({ ok: false });
    }
  });

  it('refuses what is not allowed, with a reason', () => {
    expect(say('check')).toMatchObject({ ok: false });
    expect(say('fold', unopened)).toMatchObject({ ok: false });
    expect(say('raise 10 cents')).toMatchObject({ ok: false, reason: 'The minimum is 50¢' });
    expect(say('what a hand')).toMatchObject({ ok: false });
  });

  it('reads amounts the way speech recognition writes them', () => {
    const to = (text: string, legal = facingBet) => {
      const c = say(text, legal);
      return c.ok && 'to' in c.action ? c.action.to : c.ok ? c.action.kind : c.reason;
    };
    expect(to('raise to $2.50')).toBe(250);
    expect(to('raise 2:50')).toBe(250);
    expect(to('raise 250')).toBe(250);
    expect(to('raise two dollars fifty')).toBe(250);
    expect(to('raise two fifty')).toBe(250);
    expect(to('raise to 2 dollars')).toBe(200);
    expect(to('raise two')).toBe(200);
    expect(to('raise fifty cents')).toBe(50);
    expect(to('raise seventy five cents')).toBe(75);
    expect(to('raise fifty')).toBe(50); // $50 is more than the stack, so 50¢
    expect(to('raise three big blinds')).toBe(75);
    expect(to('raise 4 BB')).toBe(100);
    expect(to('min raise')).toBe(50);
    expect(to('raise')).toBe(50);
    expect(to('raise pot')).toBe(25 + 60 + 25);
    expect(to('bet a dollar', unopened)).toBe(100);
    expect(to('raise a hundred dollars')).toBe('allin');
  });

  it('labels the command for the confirmation', () => {
    expect(say('raise to two dollars')).toMatchObject({ label: 'Raise to $2' });
    expect(say('bet 75 cents', unopened)).toMatchObject({ label: 'Bet 75¢' });
  });

  it('hears yes and cancel while a command is waiting', () => {
    expect(confirmWord('cancel')).toBe('no');
    expect(confirmWord('no wait')).toBe('no');
    expect(confirmWord('yes')).toBe('yes');
    expect(confirmWord('OK.')).toBe('yes');
    expect(confirmWord('okay')).toBe('yes');
    expect(confirmWord('Confirm')).toBe('yes');
    expect(confirmWord('raise')).toBe(null);
  });
});
