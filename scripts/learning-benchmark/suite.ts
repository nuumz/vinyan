/**
 * Task suite for the learning benchmark.
 *
 * Each family is one task type (its goal starts with a different verb, so
 * `computeTaskSignature` separates them) and hides one project convention. The
 * goal never mentions the convention; a project test enforces it. So a first
 * attempt usually breaks it, and what a system can learn on the training tasks
 * is to respect it straight away on the held-out ones.
 *
 * Vinyan puts the files that import the target into the prompt, which would show
 * the test and so give the convention away. The tests therefore build the import
 * path at run time.
 *
 * Training and held-out tasks share the convention but no file or function name.
 */

/** One call of the function under test. `throws` is the expected error message. */
export interface Case {
  args: unknown[];
  returns?: unknown;
  throws?: string;
}

export interface BenchTask {
  id: string;
  family: string;
  goal: string;
  file: string;
  fn: string;
  /** Workspace files, by relative path. */
  files: Record<string, string>;
  /** Checked after the run by the grader. Vinyan never sees these. */
  hidden: Case[];
  /** What the simulated model can propose. Never shown to a real one. */
  simulated: { good: SimulatedAnswer; naive: SimulatedAnswer };
}

export interface SimulatedAnswer {
  approach: string;
  content: string;
}

interface Family {
  id: string;
  /** `%` is replaced by the noun of the task. */
  goal: string;
  params: string;
  stub: string;
  good: { approach: string; body: string };
  naive: { approach: string; body: string };
  /** The first case is visible in the test file, the others are hidden. */
  cases: (k: number) => Case[];
}

/** No noun may contain a verb: Vinyan reads "ladder" as an "add" task. */
const NOUNS = [
  'Invoice Voucher Refund Parcel Ticket Badge Locker Tariff Ledger Coupon Permit Roster Shuttle Pallet Meter',
  'Cargo Lesson Booking Donor Garden Harbor Island Jacket Kettle Lantern Mirror Needle Orchard Pencil Quarry',
  'Rocket Sandal Tunnel Violin Window Yogurt Zipper Anchor Basket Candle Dragon Engine Falcon Guitar Hammer',
]
  .join(' ')
  .split(' ');

const FAMILIES: Family[] = [
  {
    id: 'fix',
    goal: 'Fix the total calculation for the % price. It ignores the quantity.',
    params: 'price: number, quantity: number',
    stub: '  return price;',
    good: {
      approach: 'multiply price by quantity and round the amount up to whole cents',
      body: '  return Math.ceil(Number((price * quantity * 100).toFixed(6))) / 100;',
    },
    naive: { approach: 'return plain product of both inputs', body: '  return price * quantity;' },
    cases: (k) => [
      { args: [1.234 + k, 1], returns: k + 1.24 },
      { args: [k + 0.111, 1], returns: k + 0.12 },
      { args: [k, 3], returns: 3 * k },
    ],
  },
  {
    id: 'add',
    goal: 'Add input checking to the % label function. An empty label is not allowed.',
    params: 'label: string',
    stub: '  return label;',
    good: {
      approach: 'throw error with code prefix E_INPUT when label is blank after trimming',
      body: "  if (label.trim() === '') throw new Error('E_INPUT: label is empty');\n  return label;",
    },
    naive: {
      approach: 'reject falsy string using generic exception',
      body: "  if (!label) throw new Error('empty label');\n  return label;",
    },
    cases: (k) => [
      { args: [''], throws: 'E_INPUT: label is empty' },
      { args: ['   '], throws: 'E_INPUT: label is empty' },
      { args: [`item ${k}`], returns: `item ${k}` },
    ],
  },
  {
    id: 'update',
    goal: 'Update the % lookup so that an unknown key no longer returns undefined.',
    params: 'table: Record<string, number>, key: string',
    stub: '  return table[key];',
    good: {
      approach: 'match key in lower case and fall back to minus one as missing marker',
      body: '  return table[key.toLowerCase()] ?? -1;',
    },
    naive: { approach: 'default absent entries to zero', body: '  return table[key] ?? 0;' },
    cases: (k) => [
      { args: [{ a: k }, 'zz'], returns: -1 },
      { args: [{ a: k }, 'A'], returns: k },
      { args: [{ a: k }, 'a'], returns: k },
    ],
  },
  {
    id: 'convert',
    goal: 'Convert the % duration from seconds to a readable text.',
    params: 'seconds: number',
    stub: '  return String(seconds);',
    good: {
      approach: 'format minutes and seconds as zero padded clock text with colon',
      body: "  const pad = (n: number) => String(n).padStart(2, '0');\n  return `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`;",
    },
    naive: {
      approach: 'append unit letters after each number',
      body: '  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;',
    },
    cases: (k) => [
      { args: [61 + (k % 9)], returns: `01:0${1 + (k % 9)}` },
      { args: [600], returns: '10:00' },
      { args: [5], returns: '00:05' },
    ],
  },
  {
    id: 'implement',
    goal: 'Implement paging for the % list. Return the items of one page.',
    params: 'items: number[], page: number, size: number',
    stub: '  return items;',
    good: {
      approach: 'count pages from one and cap size at three before slicing',
      body: '  const n = Math.min(size, 3);\n  return items.slice((page - 1) * n, page * n);',
    },
    naive: {
      approach: 'slice array using zero based offset',
      body: '  return items.slice(page * size, (page + 1) * size);',
    },
    cases: (k) => [
      { args: [[k, k + 1, k + 2, k + 3], 1, 2], returns: [k, k + 1] },
      { args: [[k, k + 1, k + 2, k + 3], 1, 9], returns: [k, k + 1, k + 2] },
      { args: [[k, k + 1, k + 2, k + 3], 2, 3], returns: [k + 3] },
    ],
  },
];

export const FAMILY_IDS = FAMILIES.map((f) => f.id);
/** Tasks available per family, training and held-out together. */
export const TASKS_PER_FAMILY = NOUNS.length;

function buildTask(family: Family, index: number): BenchTask {
  const noun = NOUNS[index]!;
  const fn = `${family.id}${noun}`;
  const name = `${noun.toLowerCase()}-${family.id}`;
  const file = `src/${name}.ts`;
  const source = (body: string) => `export function ${fn}(${family.params}) {\n${body}\n}\n`;
  const [visible, ...hidden] = family.cases(index + 1);
  const call = `${fn}(${visible!.args.map((a) => JSON.stringify(a)).join(', ')})`;
  const assertion =
    visible!.throws === undefined
      ? `expect(${call}).toEqual(${JSON.stringify(visible!.returns)});`
      : `expect(() => ${call}).toThrow(${JSON.stringify(visible!.throws)});`;
  return {
    id: `${family.id}-${index}`,
    family: family.id,
    goal: family.goal.replace('%', noun.toLowerCase()),
    file,
    fn,
    files: {
      [file]: source(family.stub),
      [`tests/${name}.test.ts`]: `import { expect, test } from 'bun:test';\n\nconst target = '${name}';\nconst { ${fn} } = await import(\`../src/\${target}.ts\`);\n\ntest('${fn}', () => {\n  ${assertion}\n});\n`,
    },
    hidden: [visible!, ...hidden],
    simulated: {
      good: { approach: family.good.approach, content: source(family.good.body) },
      naive: { approach: family.naive.approach, content: source(family.naive.body) },
    },
  };
}

/** Training and held-out tasks. Training tasks are interleaved across families. */
export function buildSuite(trainPerFamily: number, heldOutPerFamily: number): { train: BenchTask[]; heldOut: BenchTask[] } {
  if (trainPerFamily + heldOutPerFamily > TASKS_PER_FAMILY) {
    throw new Error(`at most ${TASKS_PER_FAMILY} tasks per family, training and held-out together`);
  }
  const range = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => from + i).flatMap((i) => FAMILIES.map((f) => buildTask(f, i)));
  return { train: range(0, trainPerFamily), heldOut: range(trainPerFamily, heldOutPerFamily) };
}
