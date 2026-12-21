import type { TableNotice } from '@fairpoker/core';
import type { Fmt } from '../format';

/** A join, rebuy, leave, seat move or blinds change in words, e.g. "Cal rebought $25 (bought in $50 in all)". */
export function noticeText(n: TableNotice, fmt: Fmt): string {
  switch (n.t) {
    case 'join':
      return n.back ? `${n.name} is back, buying in ${fmt(n.amount)}` : `${n.name} joined, buying in ${fmt(n.amount)}`;
    case 'rebuy':
      return `${n.name} rebought ${fmt(n.amount)} (bought in ${fmt(n.total)} in all)`;
    case 'leaving':
      return `${n.name} will leave after this hand`;
    case 'left':
      return n.amount > 0 ? `${n.name} left with ${fmt(n.amount)}` : `${n.name} left, out of chips`;
    case 'moved':
      return `${n.name} moved to a new device`;
    case 'blinds-next':
      return `Blinds will be ${fmt(n.smallBlind)}/${fmt(n.bigBlind)} from the next hand`;
    case 'blinds-kept':
      return `Blinds stay at ${fmt(n.smallBlind)}/${fmt(n.bigBlind)}`;
    case 'blinds':
      return `Blinds are now ${fmt(n.smallBlind)}/${fmt(n.bigBlind)}`;
    case 'practice':
      return n.on ? 'Practice mode: this game won’t be saved' : 'Practice mode off: this game will be saved';
    case 'real-next':
      return 'The real game starts after this hand';
    case 'real':
      return 'The real game has started: everyone is back to the buy-in, and results count from here';
  }
}
