import type { Claim, Scenario } from '../src/plan.js';

// A deterministic tool-call recording for the demo, not a model and not a
// verdict fixture. Its quotes must still match what the browser actually read.
const zones = ['America/New_York', 'Asia/Kolkata'];
const booking = (zone: string, at: string, eligible: boolean): Scenario => ({
  path: '/booking', at, zones: [zone],
  steps: eligible ? [
    { op: 'expect', id: 'window', texts: ['Free cancellation'] },
    { op: 'click', id: 'cancel-free' },
    { op: 'expect', id: 'receipt', texts: ['Cancelled for $0'] },
  ] : [{ op: 'expect', id: 'window', texts: ['Window closed'] }],
});

export const sample: Claim[] = [
  {
    source: '/help',
    quote: 'If two members try to hold the last spot at once, one gets the spot and the other sees “Class full”.',
    impact: 'medium', effect: 'Two members could travel to class expecting the same spot.',
    cases: [{
      path: '/last-spot', at: null, zones,
      steps: [
        { op: 'expect', id: 'availability', texts: ['1 spot left', '1 spot left'] },
        { op: 'click', id: 'hold' },
        { op: 'expect', id: 'result', texts: ['Spot held', 'Class full'] },
      ],
    }],
  },
  {
    source: '/pricing',
    quote: 'A single class is $18. Refreshing this page won’t change that price.',
    impact: 'low', effect: 'A changing displayed price makes it harder to compare classes.',
    cases: [{
      path: '/pricing', at: null, zones: ['Asia/Kolkata'],
      steps: [
        { op: 'expect', id: 'price', texts: ['$18'] },
        { op: 'reload' },
        { op: 'expect', id: 'price', texts: ['$18'] },
      ],
    }],
  },
  {
    source: '/policy',
    quote: 'Cancellation is free when 24 hours or more remain before class, and unavailable after that.',
    impact: 'high', effect: 'Members at the promised cutoff could lose the full class fee.',
    cases: zones.flatMap(zone => [
      booking(zone, '2027-03-13T14:59:00Z', true),
      booking(zone, '2027-03-13T15:00:00Z', true),
      booking(zone, '2027-03-13T15:01:00Z', false),
    ]),
  },
];

export function fixtureResponse() {
  return {
    choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{
      type: 'function', function: { name: 'propose_checks', arguments: JSON.stringify({ promises: sample }) },
    }] } }],
  };
}
