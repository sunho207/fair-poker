import type { TableNotice } from '@fairpoker/core';
import type { Fmt } from '../format';

/** A join, rebuy, leave or seat move in words, e.g. "Cal rebought $25 (bought in $50 in all)". */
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
  }
}
