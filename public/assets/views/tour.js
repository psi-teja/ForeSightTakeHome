import { store } from '../store.js';
import { h, mount } from '../ui.js';

// Start page: the three ideas, then scenarios that each open the right
// screen in the right state. Doubles as the script for the demo video.

const IDEAS = [
  ['Rules decide', 'You write rules like “California employees get California sick leave”. Nobody assigns policies by hand.'],
  ['The strongest rule wins', 'If someone can only have one of something, like a pay schedule, the rule ranked highest wins. A manual override beats everything.'],
  ['Everything has a date', 'Moves, promotions and rule changes take effect on a date, so you can see anyone’s policies on any day, past or future.'],
];

const scenarios = () => [
  ['Why is Farhan paid monthly?', 'US employees are paid bi-weekly, but Farhan is a contractor with a manual override.', `#/people/e_farhan?date=${store.today}&open=pay_schedule`],
  ['Arjun moves to California', 'See what changed on the day of the move: new sick leave and a meal-break policy, each with its reason.', '#/people/e_arjun?date=2026-03-01'],
  ['A work anniversary', 'On Arjun’s 2-year anniversary, Senior PTO starts automatically. Nobody has to remember.', '#/people/e_arjun?date=2026-12-20&open=time_off_vacation'],
  ['Add a new hire', 'Fill in the form and watch their policies appear before you save.', '#/hire?sample=1'],
  ['Change a rule safely', 'Raise the Senior PTO threshold and see exactly who would be affected before saving.', '#/rules?edit=pto_2y'],
  ['Move someone, preview first', 'Change Divya’s location and see what would be gained and lost, with reasons.', '#/people/e_divya?edit=1'],
  ['Spot gaps', 'Check that everyone has every required policy.', '#/coverage'],
  ['Who changed what', 'Every change and its effect, in plain words.', '#/activity'],
];

export function tourView(main) {
  mount(main,
    h('section', { class: 'hero' },
      h('h1', null, 'Who gets which policy, and why'),
      h('p', { class: 'lead' }, 'This tool works out which policies each employee gets (pay schedule, time off, benefits, app access and training) from rules you set once. It always shows its reasoning.')),
    h('div', { class: 'ideas' }, IDEAS.map(([title, text], i) => h('div', { class: 'idea' }, h('span', { class: 'num' }, String(i + 1)), h('h3', null, title), h('p', null, text)))),
    h('h2', null, 'Try it'),
    h('div', { class: 'scenarios' }, scenarios().map(([title, text, href], i) =>
      h('a', { class: 'scenario', href }, h('span', { class: 'step' }, `Step ${i + 1}`), h('h3', null, title), h('p', null, text), h('span', { class: 'go' }, 'Show me →')))));
}
