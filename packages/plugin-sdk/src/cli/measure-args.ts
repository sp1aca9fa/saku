// The arguments of `pnpm measure` (cli/measure.ts), parsed without side effects so they can be
// tested. Anything not understood is refused with a message, never ignored.

export const USAGE =
  'Usage: pnpm measure opens (how far each source differs from the primary on opens, highs and ' +
  'lows, from stored bars)';

export type MeasureArgs = { what: 'opens' };

/** The parsed arguments, or the message to refuse them with. */
export function parseMeasureArgs(args: string[]): MeasureArgs | { error: string } {
  if (args.length === 0) return { error: USAGE };
  const [what, ...rest] = args;
  if (what !== 'opens') return { error: `Unknown measurement ${what}.\n${USAGE}` };
  if (rest.length > 0) return { error: `Unknown argument ${rest[0]}.\n${USAGE}` };
  return { what };
}
